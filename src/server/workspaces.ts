import type { RequestStore } from './request-store'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { taskLabel } from '../shared/layout'
import type { AgentIdentity, TaskChoice, TerminalSession, WorkspaceResult } from '../shared/types'
import type { AgentLinks } from './agent-links'
import { conversationKey, type ConversationStore } from '../runtime/conversation-store'
import { writeJson } from '../runtime/json-file'
import type { Layout } from './layout'
import { restoreTab, savedTerminals, saveTab, validateTab, type SavedTab, type SavedTerminal } from '../runtime/layout-store'
import { nextNumberedName, usableDirectory, type SessionManager } from './session-manager'
import type { TaskStore } from './task-store'

// Closed workspaces are reopened only by an explicit selection. layout.json
// remains the list of visible workspaces to restore on a server restart.
export class Workspaces {
  // Only a running PTY can outlive its closed view. Keep the lookup out of
  // the archive so a new shell can never inherit a previous session's ID.
  private readonly detached = new WeakMap<TerminalSession, { tabId: string; roots: Set<string> }>()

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
        const tab = this.read(id)?.tab
        if (tab && tab.pages.length && id === 'history-' + tab.id) yield { id, tab, updatedAt: statSync(this.file(id)).mtimeMs }
      } catch { /* A damaged layout must not hide other saved workspaces. */ }
    }
  }

  capture(tabId: string) {
    const { tabs, sessions } = this.layout.snapshot()
    const tab = tabs.find(t => t.id === tabId)
    if (!tab) throw new Error('Workspace no longer exists')
    const byId = new Map(sessions.map(s => [s.id, s]))
    const saved = saveTab(tab, byId, (id, taskId) => ({
      ...this.agents.capture(id, taskId),
      inherited: this.layout.inheritsTask(id) ? true : undefined,
    }))
    const roots = new Set<string>()
    for (const pane of savedTerminals(saved.pages)) {
      const root = this.layout.rootTask(pane.taskId)
      if (root) roots.add(root)
    }
    if (saved.pages.length && !roots.size && this.requests.hasHistory(tabId)) roots.add('history-' + tabId)
    const shared = 'workspace-' + tabId
    const previous = this.record(shared)
    if (roots.size === 1) {
      const root = [...roots][0]
      writeJson(this.file(root), { version: 2, root, tab: saved })
    } else if (roots.size > 1) {
      // One shared layout. Closing another workspace can supersede just one
      // of its plan lookups without overwriting the other plan's copy.
      writeJson(this.file(shared), { version: 2, roots: [...roots], tab: saved })
      for (const root of roots) writeJson(this.file(root), { version: 2, root, workspaceId: tabId })
    }
    // Do not resurrect a detached plan from an older multi-root snapshot.
    if (previous?.version === 2 && previous.tab?.id === tabId && Array.isArray(previous.roots)) {
      for (const root of previous.roots) {
        if (typeof root !== 'string' || roots.has(root)) continue
        const link = this.record(root)
        if (link?.version === 2 && link.root === root && link.workspaceId === tabId) this.remove(root)
      }
      if (roots.size <= 1) this.remove(shared)
    }
    for (const pane of this.layout.listPanes(tabId)) {
      if (!pane.taskId) this.detached.set(this.sessions.info(pane.sessionId), { tabId, roots })
    }
  }

  // The last pane can also be closed directly from the terminal tab strip.
  captureLast(paneId: string, historyOnly = false) {
    const last = this.layout.listTabs().find(tab => tab.panes.length === 1 && tab.panes[0].paneId === paneId)
    if (last && (!historyOnly || this.requests.hasHistory(last.tabId))) this.capture(last.tabId)
  }

  openSession(sessionId: string, tabId?: string) {
    const pane = this.layout.current(sessionId)
    const taskId = pane.taskId ?? this.agents.restoring(sessionId)?.taskId
    if (!pane.tabId && !taskId) {
      // A quick session or plain shell can belong to a shared workspace too.
      const saved = this.detached.get(this.sessions.info(sessionId))
      if (saved) {
        for (const root of saved.roots) {
          const tab = this.read(root)?.tab
          if (tab?.id !== saved.tabId || ![...savedTerminals(tab.pages)].some(p => p.id === pane.paneId)) continue
          const restored = this.open(root)
          return this.layout.openSession(sessionId, restored.tabId)
        }
      }
    }
    if (!pane.tabId && taskId) {
      const root = this.layout.rootTask(taskId)!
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

  // A pending PTY is reserved by conversation, not by provider, Task or
  // cwd. AgentLinks.lookup also rechecks managed leases and suspension.
  private existing(agent: AgentIdentity, taskId?: string) {
    const paired = this.agents.lookup(agent)
    if (paired) {
      if (paired.taskId !== (taskId ?? null)) throw new Error('다른 작업에서 이미 사용 중인 대화예요.')
      return paired
    }
    const key = conversationKey(agent)
    const pending = this.sessions.list().filter(session => {
      if (session.processStatus !== 'running') return false
      const target = this.sessions.restoring(session.id)
      const resume = target?.agent ?? this.sessions.quickResume(session.id)
      if (!resume || conversationKey(resume) !== key) return false
      if (target?.taskId !== taskId || this.sessions.codexSuspended(session.id)) {
        throw new Error('연결 중인 대화의 작업을 확인해 주세요.')
      }
      return true
    })
    if (pending.length > 1) throw new Error('연결 중인 터미널이 여러 개예요. Agents에서 선택해 주세요.')
    if (pending.length) return this.layout.current(pending[0].id)
  }

  reconnectTask(taskId: string, tabId: string) {
    const root = this.layout.rootTask(taskId)
    const tab = this.layout.listTabs().find(t => t.tabId === tabId)
    if (!root || !tab?.panes.some(p => this.layout.rootTask(p.taskId ?? this.agents.restoring(p.sessionId)?.taskId) === root)) {
      throw new Error('현재 워크스페이스에 연결된 작업을 선택해 주세요.')
    }
    const links = this.conversations.forTask(taskId)
    const existing = links.map(agent => this.existing(agent, taskId)).filter(p => p !== undefined)
    if (existing.length === 1) return this.openSession(existing[0].sessionId, tabId)
    if (links.length !== 1) throw new Error('저장된 대화를 하나로 확인할 수 없어요. 터미널에서 /resume으로 선택해 주세요.')
    const { provider, conversationId } = links[0]
    const agent = { provider, conversationId }
    if (!this.conversations.canResume(agent, taskId) || this.sessions.list().some(s =>
      s.processStatus === 'running' && s.taskId === taskId &&
      (this.sessions.managedCodex(s.id) || this.sessions.foreground(s.id)))) {
      throw new Error('대화 연결을 확인할 수 없어요. Agents에서 터미널을 확인해 주세요.')
    }
    return this.layout.addPage(tabId, {}, { taskId, agent })
  }

  remove(taskId: string) {
    rmSync(this.file(taskId), { force: true })
  }

  private record(root: string) {
    try { return JSON.parse(readFileSync(this.file(root), 'utf8')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
  }

  private read(root: string): { tab: SavedTab; roots: Set<string> } | undefined {
    const data = this.record(root)
    if (data === undefined) return
    if (![1, 2].includes(data?.version) || data.root !== root) throw new Error('Invalid workspace record')
    if (data.version === 2 && data.workspaceId !== undefined) {
      const id = data.workspaceId
      if (typeof id !== 'string' || !/^[\da-f-]{36}$/i.test(id)) throw new Error('Invalid workspace ID')
      const shared = this.record('workspace-' + id)
      if (shared?.version !== 2 || shared.tab?.id !== id || !Array.isArray(shared.roots) ||
          !shared.roots.includes(root)) throw new Error('Invalid shared workspace')
      validateTab(shared.tab)
      const roots = new Set([root])
      for (const other of shared.roots) {
        if (other === root || typeof other !== 'string' || !this.tasks.has(other)) continue
        const link = this.record(other)
        if (link?.version === 2 && link.root === other && link.workspaceId === id) roots.add(other)
      }
      return { tab: shared.tab, roots }
    }
    // Legacy files may contain unrelated panes. Only their named root was
    // authorized for restore, regardless of what appears inside the tree.
    validateTab(data.tab)
    return { tab: data.tab, roots: new Set([root]) }
  }

  // Tasks predating workspace snapshots can have an exact conversation link
  // or a still-running detached terminal. A project path is never an identity.
  private fromTasks(root: string, live: TerminalSession[], warnings: string[]): SavedTab {
    const main = this.tasks.show(root)
    const pages: SavedTerminal[] = []
    const family = [main, ...this.tasks.list().filter(t => t.parentTaskId && this.layout.rootTask(t.id) === root)]
    const taskOf = (s: TerminalSession) => s.taskId ?? this.agents.restoring(s.id)?.taskId
    const reserved = live.filter(s => family.some(t => t.id === taskOf(s)))
    for (const task of family) {
      const sessions = reserved.filter(s => taskOf(s) === task.id)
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
    const openTabs = this.openTabs()
    const open = history ? this.layout.listTabs().find(t => root === 'history-' + t.tabId)?.tabId : openTabs.get(root)
    if (open) return { tabId: open, restored: false, warnings: [] }

    const warnings: string[] = []
    const sessions = this.sessions.list()
    const running = sessions.filter(s => s.processStatus === 'running')
    let saved: SavedTab | undefined
    let roots = new Set([root])
    try {
      const record = this.read(root)
      if (record) {
        saved = record.tab
        roots = record.roots
      }
    } catch {
      // A damaged record must never become a request to launch other conversations.
      warnings.push('Could not read the saved workspace. Only the Task was opened.')
      saved = { id: randomUUID(), name: 'Workspace', pages: [] }
    }
    if (history && (!saved || root !== 'history-' + saved.id)) throw new Error('Saved workspace is unavailable')
    saved ??= this.fromTasks(root, running, warnings)
    if (this.layout.listTabs().some(t => t.tabId === saved.id)) {
      return { tabId: saved.id, restored: false, warnings: ['Check the existing workspace before reconnecting this Task.'] }
    }
    const claimed = new Set<string>()
    const attached = new Set<string>()
    let hasRoot = false
    const additional: SavedTerminal[] = []
    const start = (pane: SavedTerminal) => {
      const id = pane.taskId
      if (id && !this.tasks.has(id)) return
      const family = this.layout.rootTask(id)
      if (family && (!roots.has(family) || openTabs.has(family))) return
      const match = running.find(s => s.paneId === pane.id)
      if (match && ((match.taskId ?? this.agents.restoring(match.id)?.taskId) !== id || this.layout.current(match.id).tabId || attached.has(match.id))) return
      let resume: SavedTerminal['agent']
      let existing: ReturnType<Workspaces['existing']>
      if (pane.agent && (id || pane.quick)) {
        const key = conversationKey(pane.agent)
        try {
          const valid = id ? this.conversations.canResume(pane.agent, id) : !this.conversations.get(key)
          if (!valid) warnings.push('Check the saved conversation for ' + pane.name + ' before resuming.')
          else if (!claimed.has(key)) {
            claimed.add(key)
            existing = this.existing(pane.agent, id)
            resume = pane.agent
          }
        } catch { warnings.push('Conversation links unavailable. Skipped resume for ' + pane.name) }
      }
      if (match) {
        // Keep even an idle shell. If its agent ended meanwhile, resume in
        // another fresh PTY so input can never land in a running program.
        if (resume && existing?.sessionId !== match.id && !this.sessions.foreground(match.id) &&
            !this.sessions.managedCodex(match.id) && !this.sessions.restoring(match.id) && !this.sessions.quickResume(match.id)) {
          claimed.delete(conversationKey(resume))
          additional.push({ ...pane, id: randomUUID(), name: pane.name.slice(0, 110) + ' · resume' })
        } else if (resume && !existing) {
          warnings.push('Check the active terminal for ' + pane.name + ' before resuming.')
        }
        attached.add(match.id)
        if (family === root) hasRoot = true
        return { kind: 'terminal' as const, id: match.paneId, sessionId: match.id }
      }
      if (existing) {
        if (existing.tabId || attached.has(existing.sessionId)) return
        attached.add(existing.sessionId)
        if (family === root) hasRoot = true
        return { kind: 'terminal' as const, id: existing.paneId, sessionId: existing.sessionId }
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
        if (id && pane.inherited && !resume) this.layout.inheritTask(sessionId)
      } catch (error) {
        warnings.push(pane.name + ' could not start. ' + (error as Error).message)
        return
      }
      if (family === root) hasRoot = true
      return { kind: 'terminal' as const, id: paneId, sessionId }
    }
    let tab = restoreTab(saved, start)
    if (!hasRoot && !history) {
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
