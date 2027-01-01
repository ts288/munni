import { randomUUID } from 'node:crypto'
import { terminalPanes } from '../shared/layout'
import type { CloseCandidate, CloseResult, CloseSelection, SessionCaller, SessionReview } from '../shared/session-close'
import type { Work } from '../shared/work'
import type { AgentLinks } from './agent-links'
import type { Layout } from './layout'
import type { SessionManager } from './session-manager'
import type { WorkStore } from './work-store'
import type { CodexRequests } from './codex-requests'

type Review = { id: string; owner: string; targets: Map<string, string> }

// Reviews live only on this server. They never grant input, read or approval access.
export class SessionClosures {
  private reviews = new Map<string, Review>()
  // releaseCodex runs inside the synchronous session.removed notification.
  private removing?: { sessionId: string; turnId?: string; released?: Promise<void> }

  releasing(id: string) {
    return this.removing?.sessionId === id ? this.removing : undefined
  }

  constructor(private layout: Layout, private sessions: SessionManager, private agents: AgentLinks,
    private work: WorkStore, private interactions: CodexRequests,
    private matchesGroup: (id: string, marker?: string) => boolean) {}

  forget(sessionId: string) { this.reviews.delete(sessionId) }

  private snapshot(source: SessionCaller) {
    this.sessions.refreshAgents()
    const { agent, sessionId: caller, paneId, taskId } = source
    const pane = agent && this.agents.lookup(agent)
    if (!agent || !pane?.tabId || pane.sessionId !== caller || pane.paneId !== paneId)
      throw new Error('Inspect from a verified conversation in an open workspace.')
    this.agents.checkControl(source, caller, this.matchesGroup, () => false, false)
    const { sessions, tabs } = this.layout.snapshot()
    const tab = tabs.find(t => t.id === pane.tabId)!
    const owner = JSON.stringify([tab.id, caller, paneId, taskId, agent.provider, agent.conversationId])
    const targets = new Map<string, string>()
    const candidates: CloseCandidate[] = []
    const families = new Map<string, Work>()
    const byId = new Map(sessions.map(s => [s.id, s]))
    const pages = tab.pages.map(page => ({ page, panes: [...terminalPanes(page)] }))
    const local = pages.flatMap(({ panes }) => panes.map(p => byId.get(p.sessionId)!))
    for (const { page, panes } of pages) {
      panes.forEach(({ sessionId, id }, index) => {
        if (sessionId === caller) return
        const s = byId.get(sessionId)!
        const warnings: string[] = []
        const state = this.sessions.closeState(sessionId)
        const pending = this.interactions.pendingWait(sessionId)
        const ref = this.agents.reference(sessionId, s.agent)
        if (state?.running || s.agentState === 'running' || (s.agentWait && 'running' in s.agentWait && s.agentWait.running)) warnings.push('작업 중')
        if (state?.waiting || pending || s.agentWait || s.agentState === 'waiting')
          warnings.push(s.agentWait?.kind === 'permission' || pending?.kind === 'permission' ? '승인 대기' : '질문 또는 입력 대기')
        if (state?.draft || state?.composing) warnings.push('입력 중인 내용 확인 필요')
        if (s.taskId && !families.has(s.taskId)) {
          try {
            const work = this.work.show(s.taskId)
            for (const node of work.nodes) families.set(node.id, work)
          } catch { warnings.push('작업 상태 확인 불가') }
        }
        const work = s.taskId ? families.get(s.taskId) : undefined
        // A split can inherit a Task for navigation without becoming its main or worker.
        const node = !s.agent && this.layout.inheritsTask(sessionId) ? undefined : work?.nodes.find(n => n.id === s.taskId)
        const open = node ? work!.open.filter(e => e.taskId === node.id &&
          (!e.sessionId || e.sessionId === sessionId) && (!e.workspaceId || e.workspaceId === tab.id) &&
          (!e.conversationRef || e.conversationRef === ref)) : []
        const main = node?.implementation?.conversationRef ?? node?.mainRef
        if (node) {
          if (node.status === 'in_progress' && !warnings.includes('작업 중')) warnings.push('Task 진행 중')
          if (node.status === 'blocked') warnings.push('Task 중단')
          for (const note of open)
            warnings.push(note.kind === 'approval' ? '승인 요청 미해결' : '질문 미해결')
          if ((!main || main === ref) && work!.nodes.some(n => n.parentTaskId === node.id &&
              local.some(other => other.taskId === n.id && other.processStatus === 'running' &&
                (n.status === 'in_progress' || other.agentState === 'running' || other.agentState === 'waiting' || other.agentWait))))
            warnings.push('진행 중인 작업자를 지휘하는 메인')
        }
        if (s.processStatus === 'running' && (!ref || !s.agentState || ['idle', 'error'].includes(s.agentState)))
          warnings.push('현재 작업 및 미저장 내용 확인 필요')
        const item: CloseCandidate = {
          sessionId, paneId: id, pageId: page.page?.id ?? page.id, page: page.page?.name ?? s.name,
          pane: index + 1, split: panes.length > 1, name: s.name, cwd: s.initialCwd,
          agent: s.agent, agentState: s.agentState, processStatus: s.processStatus,
          taskId: s.taskId, task: node?.title, status: node?.status,
          role: node ? node.parentTaskId ? 'worker' : 'main' : 'terminal', warnings,
        }
        candidates.push(item)
        // Pane numbers are display hints. A new neighbour is never a target.
        const { pane: _number, split: _split, ...identity } = item
        targets.set(sessionId, JSON.stringify([identity, s.pid, s.createdAt, ref, node?.parentTaskId, main,
          state, s.agentVersion, s.agentWait, pending, this.interactions.closeState(sessionId), open.map(e => e.seq)]))
      })
    }
    return { tab, owner, targets, candidates }
  }

  inspect(source: SessionCaller): SessionReview {
    const { tab, owner, targets, candidates } = this.snapshot(source)
    const review = randomUUID()
    this.reviews.set(source.sessionId, { id: review, owner, targets })
    return { review, caller: source.sessionId, workspaceId: tab.id, workspace: tab.name, candidates,
      impact: '프로세스가 중단되고 화면 버퍼가 사라집니다. 미저장 내용은 확인할 수 없습니다. 저장된 Task·계획·테스트·기록은 유지되며 대화 재개 여부는 별도입니다.' }
  }

  async close({ source, review, sessionIds }: CloseSelection): Promise<CloseResult> {
    const previous = this.reviews.get(source.sessionId)
    if (!previous || previous.id !== review) throw new Error('Inspect the workspace again. Review expired.')
    this.forget(source.sessionId)
    const { tab, owner, targets } = this.snapshot(source)
    if (owner !== previous.owner || !Array.isArray(sessionIds) || !sessionIds.length ||
        new Set(sessionIds).size !== sessionIds.length ||
        sessionIds.some(id => !previous.targets.has(id) || previous.targets.get(id) !== targets.get(id)))
      throw new Error('Selection or workspace changed. Inspect again and confirm the new selection.')
    // Validate the whole batch before the first synchronous layout mutation.
    const errors = new Map<string, string>()
    const pending = new Map<string, Promise<unknown>>()
    for (const sessionId of sessionIds) {
      try {
        const exit = this.sessions.exitConfirmation(sessionId)
        this.removing = { sessionId, turnId: this.interactions.closeState(sessionId)?.turnId }
        this.layout.killSession(sessionId)
        pending.set(sessionId, Promise.all([exit, this.removing.released]))
      } catch (error) {
        errors.set(sessionId, String(error))
      } finally {
        this.removing = undefined
      }
    }
    // Leave time for the reply inside the CLI's five-second socket timeout.
    await Promise.all(Array.from(pending, async ([sessionId, confirmation]) => {
      const deadline = Promise.withResolvers<void>()
      const timer = setTimeout(() => deadline.reject(new Error('Process exit could not be confirmed')), 3500)
      try { await Promise.race([confirmation, deadline.promise]) }
      catch (error) { errors.set(sessionId, String(error)) }
      finally { clearTimeout(timer) }
    }))
    const remaining = new Set(this.sessions.list().map(s => s.id))
    const closed: string[] = []
    const failed: CloseResult['failed'] = []
    for (const sessionId of sessionIds) {
      if (!remaining.has(sessionId) && !errors.has(sessionId)) closed.push(sessionId)
      else failed.push({ sessionId, reason: errors.get(sessionId) ?? 'Session still open' })
    }
    const current = this.layout.snapshot().tabs.find(t => t.id === tab.id)
    const retained = current?.pages.flatMap(page => [...terminalPanes(page)].map(p => p.sessionId))
      .filter(id => !sessionIds.includes(id) && remaining.has(id)) ?? []
    return { closed, failed, retained }
  }
}
