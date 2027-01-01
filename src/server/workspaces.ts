import type { RequestStore } from './request-store'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { taskLabel, terminalPanes } from '../shared/layout'
import type { AgentIdentity, TaskChoice, TerminalSession, WorkspaceResult } from '../shared/types'
import type { AgentLinks } from './agent-links'
import { conversationKey, type ConversationStore } from '../runtime/conversation-store'
import { writeJson } from '../runtime/json-file'
import type { Layout } from './layout'
import { restoreTab, saveTab, validateTab, type SavedTab, type SavedTerminal } from '../runtime/layout-store'
import { nextNumberedName, usableDirectory, type SessionManager } from './session-manager'
import type { TaskStore } from './task-store'

// Closed workspaces are reopened only by an explicit selection. layout.json
// remains the list of visible workspaces to restore on a server restart.
export class Workspaces {
  constructor(private directory: string, private layout: Layout, private sessions: SessionManager,
    private tasks: TaskStore, private agents: AgentLinks, private conversations: ConversationStore,
    private requests: RequestStore) {}

  private file(root: string) {
    return join(this.directory, 'closed-workspaces', encodeURIComponent(root) + '.json')
  }

  private openTabs() {
    const result = new Map<string, string>()
    // Prefer a workspace containing the main Task to a standalone worker.
    for (const tab of this.layout.listTabs()) {
      for (const pane of tab.panes) {
        const taskId = pane.taskId ?? this.agents.restoring(pane.sessionId)?.taskId
        if (!taskId) continue
        const root = this.layout.rootTask(taskId)!
        if (!result.has(root) || root === taskId) result.set(root, tab.tabId)
      }
    }
    return result
  }

  list(): TaskChoice[] {
    const open = this.openTabs()
    const choices: TaskChoice[] = this.tasks.list().filter(task => !task.parentTaskId)
      .map(({ id, title, projectId, effectiveWorkingDirectory, updatedAt, parentTaskId, status }) =>
        ({ id, title, projectId, effectiveWorkingDirectory, updatedAt, parentTaskId, status, openTabId: open.get(id) }))
    const visible = new Set(this.layout.listTabs().map(tab => tab.tabId))
    for (const { id, tab, updatedAt } of this.savedHistories()) {
      if (visible.has(tab.id)) continue
      const projectId = this.firstDirectory(tab)
      choices.push({ id, title: tab.name, projectId, effectiveWorkingDirectory: projectId,
        updatedAt, status: 'pending', parentTaskId: null, historyOnly: true })
    }
    return choices.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  private firstDirectory(tab: SavedTab) {
    let leaf = tab.pages[0]
    while (leaf.kind === 'split') leaf = leaf.first
    return leaf.cwd
  }

  private *savedHistories() {
    let files
    try { files = readdirSync(join(this.directory, 'closed-workspaces')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const file of files) {
      if (!/^history-[0-9a-f-]{36}\.json$/i.test(file)) continue
      const id = file.slice(0, -5)
      try {
        const tab = this.read(id)
        if (tab && tab.pages.length && id === 'history-' + tab.id) yield { id, tab, updatedAt: statSync(this.file(id)).mtimeMs }
      } catch { /* A damaged layout must not hide other saved workspaces. */ }
    }
  }

  capture(tabId: string) {
    const { tabs, sessions } = this.layout.snapshot()
    const tab = tabs.find(t => t.id === tabId)
    if (!tab) throw new Error('Workspace no longer exists')
    const byId = new Map(sessions.map(s => [s.id, s]))
    const firstTask = tab.taskId ?? tab.pages.flatMap(p => [...terminalPanes(p)])
      .map(p => byId.get(p.sessionId)?.taskId ?? this.agents.restoring(p.sessionId)?.taskId).find(Boolean)
    const task = this.layout.rootTask(firstTask)
    const history = 'history-' + tabId
    if (!task && !this.requests.hasHistory(tabId)) return
    const root = task ?? history
    const saved = saveTab(tab, byId, (id, taskId) => this.agents.capture(id, taskId))
    if (saved.pages.length) writeJson(this.file(root), { version: 1, root, tab: saved })
  }

  // The last pane can also be closed directly from the terminal tab strip.
  captureLast(paneId: string, historyOnly = false) {
    const last = this.layout.listTabs().find(tab => tab.panes.length === 1 && tab.panes[0].paneId === paneId)
    if (last && (!historyOnly || this.requests.hasHistory(last.tabId))) this.capture(last.tabId)
  }

  openSession(sessionId: string, tabId?: string) {
    const pane = this.layout.current(sessionId)
    if (!pane.tabId && !pane.taskId) {
      // A Task-less workspace owns its recording setting and board by tab ID.
      // Recover only an exact saved pane, never another tab with the same cwd.
      const contains = (page: SavedTab['pages'][number]): boolean => page.kind === 'terminal'
        ? page.id === pane.paneId
        : contains(page.first) || contains(page.second)
      for (const { id, tab } of this.savedHistories()) {
        if (!tab.pages.some(contains)) continue
        const restored = this.open(id)
        return this.layout.openSession(sessionId, restored.tabId)
      }
    }
    if (!pane.tabId && pane.taskId) {
      const root = this.layout.rootTask(pane.taskId)!
      const open = this.openTabs().get(root)
      if (!open) {
        // Selecting a detached agent must not strand its sibling terminals.
        const restored = this.open(root)
        return this.layout.openSession(sessionId, restored.tabId)
      }
      tabId = open
    }
    return this.layout.openSession(sessionId, tabId)
  }

  reconnectTask(taskId: string, tabId: string) {
    const root = this.layout.rootTask(taskId)
    const tab = this.layout.listTabs().find(t => t.tabId === tabId)
    if (!root || !tab?.panes.some(p => this.layout.rootTask(p.taskId ?? this.agents.restoring(p.sessionId)?.taskId) === root)) {
      throw new Error('현재 워크스페이스에 연결된 작업을 선택해 주세요.')
    }
    const links = this.conversations.forTask(taskId)
    if (links.length !== 1) throw new Error('저장된 대화를 하나로 확인할 수 없어요. 터미널에서 /resume으로 선택해 주세요.')
    const { provider, conversationId } = links[0]
    const agent = { provider, conversationId }
    const paired = this.agents.lookup(agent)
    if (paired) {
      if (paired.taskId !== taskId) throw new Error('다른 작업에서 이미 사용 중인 대화예요.')
      return this.openSession(paired.sessionId, tabId)
    }
    // The CLI can still be starting up when another window requests the same Task.
    const live = this.sessions.list().filter(s => s.processStatus === 'running' &&
      (this.agents.restoring(s.id)?.taskId === taskId || (s.taskId === taskId && this.sessions.foreground(s.id))))
    if (live.length > 1) throw new Error('연결된 터미널이 여러 개예요. Agents에서 선택해 주세요.')
    if (live.length) return this.openSession(live[0].id, tabId)
    return this.layout.addPage(tabId, {}, { taskId, agent })
  }

  remove(taskId: string) {
    rmSync(this.file(taskId), { force: true })
  }

  private read(root: string): SavedTab | undefined {
    let data
    try { data = JSON.parse(readFileSync(this.file(root), 'utf8')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    if (data?.version !== 1 || data.root !== root) throw new Error('Invalid workspace record')
    validateTab(data.tab)
    return data.tab
  }

  // Tasks predating workspace snapshots can have an exact conversation link
  // or a still-running detached terminal. A project path is never an identity.
  private fromTasks(root: string, live: TerminalSession[], warnings: string[]): SavedTab {
    const main = this.tasks.show(root)
    const pages: SavedTerminal[] = []
    const family = [main, ...this.tasks.list().filter(t => t.parentTaskId && this.layout.rootTask(t.id) === root)]
    const reserved = live.filter(s => family.some(t => t.id === s.taskId))
    for (const task of family) {
      const sessions = live.filter(s => s.taskId === task.id)
      for (const session of sessions) {
        pages.push({ kind: 'terminal', id: session.paneId, taskId: task.id, name: session.name, cwd: session.initialCwd })
      }
      if (sessions.length) continue
      let links: AgentIdentity[] = []
      try { links = this.conversations.forTask(task.id) }
      catch {
        if (task.id === root) warnings.push('Conversation links unavailable. Opened only the Task.')
      }
      if (!links.length && task.id !== root) continue
      const [link] = links
      const agent = links.length === 1 ? { provider: link.provider, conversationId: link.conversationId } : undefined
      if (links.length > 1) warnings.push(task.title + ' has multiple conversations. Use /resume to select one.')
      pages.push({ kind: 'terminal', id: randomUUID(), name: nextNumberedName([...reserved, ...pages]),
        taskId: task.id, cwd: task.effectiveWorkingDirectory, agent })
    }
    const name = taskLabel(main.title, 'Workspace')
    return { id: randomUUID(), name, pages, primaryPaneId: pages[0].id }
  }

  open(taskId: string): WorkspaceResult {
    const history = /^history-[0-9a-f-]{36}$/i.test(taskId)
    const root = history ? taskId : this.layout.rootTask(this.tasks.get(taskId).id)!
    const open = history ? this.layout.listTabs().find(t => root === 'history-' + t.tabId)?.tabId : this.openTabs().get(root)
    if (open) return { tabId: open, restored: false, warnings: [] }

    const warnings: string[] = []
    const sessions = this.sessions.list()
    const running = sessions.filter(s => s.processStatus === 'running')
    let saved: SavedTab | undefined
    try { saved = this.read(root) }
    catch {
      // A damaged record must never become a request to launch other conversations.
      warnings.push('Could not read the saved workspace. Only the Task was opened.')
      saved = { id: randomUUID(), name: 'Workspace', pages: [] }
    }
    if (history && (!saved || root !== 'history-' + saved.id)) throw new Error('Saved workspace is unavailable')
    saved ??= this.fromTasks(root, running, warnings)
    if (this.layout.listTabs().some(t => t.tabId === saved.id)) saved.id = randomUUID()
    const claimed = new Set<string>()
    const attached = new Set<string>()
    let hasTask = false
    const additional: SavedTerminal[] = []
    const start = (pane: SavedTerminal) => {
      const id = pane.taskId
      if (id && (!this.tasks.has(id) || this.layout.rootTask(id) !== root)) return
      const match = running.find(s => s.paneId === pane.id)
      if (match && ((match.taskId ?? this.agents.restoring(match.id)?.taskId) !== id || this.layout.current(match.id).tabId || attached.has(match.id))) return
      let resume: AgentIdentity | undefined
      if (id && pane.agent) {
        const key = conversationKey(pane.agent)
        try {
          if (this.conversations.get(key)?.taskId === id && !claimed.has(key)) {
            claimed.add(key)
            resume = pane.agent
          }
        } catch { warnings.push('Conversation links unavailable. Skipped resume for ' + pane.name) }
      }
      if (!id && pane.quick && pane.agent && !match) {
        const key = conversationKey(pane.agent)
        if (!claimed.has(key) && !this.conversations.get(key)) {
          claimed.add(key)
          resume = pane.agent
        }
      }
      if (match) {
        // Keep even an idle shell. If its agent ended meanwhile, resume in
        // another fresh PTY so input can never land in a running program.
        if (resume && !this.agents.restoring(match.id) && !this.sessions.foreground(match.id)) {
          claimed.delete(conversationKey(resume))
          additional.push({ ...pane, id: randomUUID(), name: pane.name.slice(0, 110) + ' · resume' })
        }
        attached.add(match.id)
        if (id) hasTask = true
        return { kind: 'terminal' as const, id: match.paneId, sessionId: match.id }
      }
      if (resume) {
        const paired = this.agents.lookup(resume)
        if (paired) {
          if (paired.tabId || paired.taskId !== id || attached.has(paired.sessionId)) return
          attached.add(paired.sessionId)
          if (id) hasTask = true
          return { kind: 'terminal' as const, id: paired.paneId, sessionId: paired.sessionId }
        }
      }
      const taskDir = id ? this.tasks.show(id).effectiveWorkingDirectory : undefined
      const dir = resume ? pane.agent?.cwd ?? taskDir ?? pane.cwd : pane.cwd
      let cwd = dir
      if (!usableDirectory(dir)) {
        warnings.push('Unavailable directory for ' + pane.name + '. Opened a shell without resuming.')
        resume = undefined
        cwd = taskDir && usableDirectory(taskDir) ? taskDir : homedir()
      }
      const sessionId = randomUUID()
      const paneId = sessions.some(s => s.paneId === pane.id) ? randomUUID() : pane.id
      try {
        this.sessions.create({ sessionId, paneId, tabId: saved.id, taskId: id ?? null },
          () => this.layout.killSession(sessionId), cwd, pane.name, resume && id ? { agent: resume, taskId: id } : undefined,
          undefined, pane.quick ? { resume: id ? undefined : resume } : undefined)
      } catch (error) {
        warnings.push(pane.name + ' could not start. ' + (error as Error).message)
        return
      }
      if (id) hasTask = true
      return { kind: 'terminal' as const, id: paneId, sessionId }
    }
    let tab = restoreTab(saved, start)
    if (!hasTask && !history) {
      const task = this.tasks.show(root)
      const leaf = start({ kind: 'terminal', id: randomUUID(), name: '1', taskId: root, cwd: task.effectiveWorkingDirectory })
      if (leaf) {
        if (tab) tab.pages.unshift(leaf)
        else tab = { id: saved.id, name: saved.name, primarySessionId: leaf.sessionId, pages: [leaf] }
        tab.primarySessionId = leaf.sessionId
      }
    }
    if (!tab) throw new Error(warnings.join(' ') || 'Could not reopen workspace')
    for (const pane of additional) {
      const leaf = start(pane)
      if (leaf) tab.pages.push(leaf)
    }
    this.layout.restoreWorkspace(tab)
    if (history) this.remove(root)
    return { tabId: tab.id, restored: true, warnings }
  }
}
