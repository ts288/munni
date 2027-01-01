import { randomUUID } from 'node:crypto'
import { agentTabName, terminalName, containsPane, replacePane, taskLabel, terminalPanes } from '../shared/layout'
import type { PlanStore } from './plan-store'
import { splitDirections, type CurrentPane, type LayoutFocus, type PageTarget, type PaneInfo, type PaneLink, type PaneSplit, type PaneTree,
  type TabCreate, type TerminalOptions, type TerminalSession, type TerminalTab } from '../shared/types'
import { nextNumberedName, SessionManager, usableDirectory, type QuickLaunch } from './session-manager'
import { conversationKey, type ConversationStore } from '../runtime/conversation-store'
import { restoreLayout, type RestoreTarget } from '../runtime/layout-store'
import type { TaskStore } from './task-store'
import type { ServerEvent } from '../shared/protocol'
import type { WorkerExecution } from '../shared/worker-execution'

type Workspace = Omit<TerminalTab, 'taskId'>
type Leaf = Extract<PaneTree, { kind: 'terminal' }>

function newPage(pages: Workspace['pages'], leaf: Leaf, name?: string) {
  const used = pages.flatMap(tree => tree.page ?? [])
  return { ...leaf, page: { id: randomUUID(), name: name ?? nextNumberedName(used) } }
}

export class Layout {
  incompleteRestore = false
  private readonly tabs = new Map<string, Workspace>()
  private readonly inherited = new WeakSet<TerminalSession>()

  constructor(
    private readonly sessions: SessionManager,
    private readonly tasks: TaskStore,
    private readonly emit: (event: ServerEvent) => void,
    dataDirectory: string,
    conversations: ConversationStore,
    private readonly plans: PlanStore,
  ) {
    conversations.resolveRoots(id => this.tasks.has(id) ? this.rootTask(id) : null)
    const launched = new Set<string>()
    const tabs = restoreLayout(dataDirectory, (tabId, pane) => {
      const sessionId = randomUUID()
      let resume: typeof pane.agent
      let cwd = pane.cwd
      // A saved pane is not a live agent. Require the exact provider and
      // conversation recorded here, even if this Task has just one link.
      if (pane.taskId && pane.agent) {
        try {
          const key = conversationKey(pane.agent)
          const directory = pane.agent.cwd ?? this.tasks.show(pane.taskId).effectiveWorkingDirectory
          if (!launched.has(key) && this.tasks.has(pane.taskId) &&
              conversations.canResume(pane.agent, pane.taskId) && usableDirectory(directory)) {
            resume = pane.agent
            cwd = directory
          } else this.incompleteRestore = true
        } catch (error) {
          this.incompleteRestore = true
          console.error('Could not verify saved agent for pane', pane.id, error)
        }
      }
      if (pane.quick && !pane.taskId && pane.agent) {
        const key = conversationKey(pane.agent)
        const dir = pane.agent.cwd ?? pane.cwd
        if (!launched.has(key) && !conversations.get(key) && usableDirectory(dir)) {
          resume = pane.agent
          cwd = dir
        }
      }
      // Reserve this pane while the provider starts. Publish the Task only
      // after a hook, confirmed pairing or verified local writer.
      this.sessions.create({
        sessionId, paneId: pane.id, tabId, taskId: null,
      }, () => this.killSession(sessionId), cwd, pane.name, resume && pane.taskId ? { agent: resume, taskId: pane.taskId } : undefined,
        undefined, pane.quick ? { resume: pane.taskId ? undefined : resume } : undefined)
      if (resume) launched.add(conversationKey(resume))
      return sessionId
    }, () => { this.incompleteRestore = true })
    for (const tab of tabs) this.tabs.set(tab.id, this.restorePages(tab))
  }

  private taskTabName(taskId: string) {
    const task = this.tasks.get(taskId)
    // A missing or unreadable parent plan must not prevent session recovery.
    if (task.parentTaskId) {
      try { return agentTabName(task, this.plans.show(task.parentTaskId)) }
      catch (error) { console.warn('Could not read task order for tab', taskId, error) }
    }
    return agentTabName(task)
  }

  private agentPageName(sessionId: string) {
    const session = this.sessions.info(sessionId)
    const taskId = this.sessions.restoring(sessionId)?.taskId ??
      (session.taskId && this.sessions.foreground(sessionId) ? session.taskId : undefined)
    return taskId ? this.taskTabName(taskId) : undefined
  }

  private restorePages(tab: Workspace) {
    // Older auto-named pages stored the full Task title. Respect custom names.
    const used = tab.pages.flatMap(tree => tree.page ?? [])
    for (const tree of tab.pages) {
      if (tree.page) {
        if (tree.kind === 'terminal') {
          const taskId = this.sessions.restoring(tree.sessionId)?.taskId
          if (taskId && tree.page.name === this.taskName(taskId)) tree.page.name = this.taskTabName(taskId)
        }
        continue
      }
      const name = tree.kind === 'terminal' ? this.agentPageName(tree.sessionId) : undefined
      tree.page = { id: randomUUID(), name: name ?? nextNumberedName(used) }
      used.push(tree.page)
    }
    return tab
  }

  private changed() {
    this.emit({ event: 'layout.changed' })
  }

  rootTask(id: string | undefined) {
    if (!id) return null
    let task = this.tasks.get(id)
    while (task.parentTaskId) task = this.tasks.get(task.parentTaskId)
    return task.id
  }

  // Keep the original terminal as the default even after a left or upper split.
  private workspaceTask(tab: Workspace) {
    return this.sessions.info(tab.primarySessionId).taskId ?? null
  }

  // Preserve a shell's default Task and directory without treating a Codex
  // started by its user as an explicitly assigned plan terminal.
  inheritsTask(sessionId: string) {
    return this.inherited.has(this.sessions.info(sessionId))
  }

  inheritTask(sessionId: string) {
    this.inherited.add(this.sessions.info(sessionId))
  }

  snapshot() {
    const tabs = Array.from(this.tabs.values(), tab => ({ ...tab, taskId: this.workspaceTask(tab) }))
    return { tabs, sessions: this.sessions.layoutSessions() }
  }

  restoreWorkspace(tab: Workspace) {
    if (this.tabs.has(tab.id)) throw new Error('Workspace already open')
    this.tabs.set(tab.id, this.restorePages(tab))
    this.changed()
  }

  private getTab(id: string) {
    const tab = this.tabs.get(id)
    if (!tab) throw new Error(`Workspace does not exist: ${id}`)
    return tab
  }

  private findPane(id: string) {
    for (const tab of this.tabs.values()) {
      const page = tab.pages.findIndex(tree => containsPane(tree, id))
      if (page === -1) continue
      for (const leaf of terminalPanes(tab.pages[page])) {
        if (leaf.id === id) return { tab, page, leaf }
      }
    }
    return undefined
  }

  workspaceName(paneId: string) {
    return this.findPane(paneId)?.tab.name
  }

  private requirePane(id: string) {
    const location = this.findPane(id)
    if (!location) throw new Error(`Pane view is closed or does not exist: ${id}`)
    return location
  }

  private describe(tab: Workspace, leaf: Leaf): PaneInfo {
    const session = this.sessions.info(leaf.sessionId)
    return {
      paneId: leaf.id, tabId: tab.id, sessionId: leaf.sessionId,
      taskId: session.taskId ?? null, name: session.name,
    }
  }

  private panes(tab: Workspace) {
    return tab.pages.flatMap(page => Array.from(terminalPanes(page), leaf => this.describe(tab, leaf)))
  }

  listPanes(tabId?: string) {
    return tabId === undefined ? [...this.tabs.values()].flatMap(tab => this.panes(tab)) : this.panes(this.getTab(tabId))
  }

  listTabs(taskId?: string) {
    return [...this.tabs.values()]
      .map(tab => ({ tabId: tab.id, name: tab.name, taskId: this.workspaceTask(tab), panes: this.panes(tab) }))
      .filter(tab => taskId === undefined || tab.taskId === taskId || tab.panes.some(pane => pane.taskId === taskId))
  }

  current(sessionId: string): CurrentPane {
    const { paneId, taskId, initialCwd, name } = this.sessions.info(sessionId)
    return {
      sessionId, paneId, name, initialCwd, taskId: taskId ?? null,
      taskCwd: taskId ? this.tasks.show(taskId).effectiveWorkingDirectory : null,
      tabId: this.findPane(paneId)?.tab.id ?? null,
    }
  }

  private newTab(leaf: Leaf, name = nextNumberedName(this.tabs.values(), 'Workspace '), pageName?: string): Workspace {
    return { id: randomUUID(), name, pages: [newPage([], leaf, pageName)], primarySessionId: leaf.sessionId }
  }

  private workingDirectory(taskId: string | null, explicit?: string, fallback?: string) {
    const effective = taskId === null ? undefined : this.tasks.show(taskId).effectiveWorkingDirectory
    return explicit ?? effective ?? fallback
  }

  private spawn(tab: Workspace, leaf: Leaf, taskId: string | null, cwd?: string, name?: string, openInGui = false,
    worker?: WorkerExecution, restoring?: RestoreTarget, quick?: QuickLaunch) {
    const previous = this.tabs.get(tab.id)
    // PTY names are independent from page numbers and can be changed separately.
    const label = name === undefined ? nextNumberedName(previous ? this.panes(previous) : []) : name
    this.tabs.set(tab.id, tab)
    try {
      this.sessions.create({
        sessionId: leaf.sessionId, paneId: leaf.id, tabId: tab.id, taskId,
      }, () => this.killSession(leaf.sessionId), cwd, label, restoring, worker, quick)
    } catch (error) {
      if (previous) this.tabs.set(tab.id, previous)
      else this.tabs.delete(tab.id)
      throw error
    }
    this.emit({ event: 'session.created', sessionId: leaf.sessionId, openInGui })
  }

  createTab(input: TabCreate, openInGui = false) {
    const taskId = input.taskId ?? null
    const name = input.name === undefined ? undefined : terminalName(input.name, 'Workspace')
    const leaf = { kind: 'terminal', id: randomUUID(), sessionId: randomUUID() } as const
    const tab = this.newTab(leaf, name)
    this.spawn(tab, leaf, taskId, this.workingDirectory(taskId, input.cwd, input.fromCwd), name, openInGui)
    return this.describe(tab, leaf)
  }

  createSession(options: TerminalOptions & { taskId?: string; openInGui?: boolean }): TerminalSession {
    const { sessionId } = this.createTab(options, options.openInGui === true)
    return this.sessions.info(sessionId)
  }

  addPage(tabId: string, options: TerminalOptions, worker?: { taskId: string; execution: WorkerExecution } | RestoreTarget,
    quick?: QuickLaunch) {
    const tab = this.getTab(tabId)
    const leaf = { kind: 'terminal', id: randomUUID(), sessionId: randomUUID() } as const
    const taskId = worker?.taskId ?? this.workspaceTask(tab)
    const cwd = this.workingDirectory(taskId, options.cwd, this.sessions.info(tab.primarySessionId).initialCwd)
    const name = worker ? this.taskName(worker.taskId) : options.name
    const page = newPage(tab.pages, leaf, worker ? this.taskTabName(worker.taskId) : name)
    const updated = { ...tab, pages: [...tab.pages, page] }
    // As on cold start, wait for the provider to verify a resumed conversation
    // before publishing the Task link. Never paste a command into an existing PTY.
    const resume = worker && 'agent' in worker ? worker : undefined
    this.spawn(updated, leaf, resume ? null : taskId, cwd, name, false,
      worker && 'execution' in worker ? worker.execution : undefined, resume, quick)
    if (taskId && !worker) this.inheritTask(leaf.sessionId)
    return this.describe(updated, leaf)
  }

  taskName(taskId: string) {
    return taskLabel(this.tasks.get(taskId).title)
  }

  private page({ tabId, pageId }: PageTarget) {
    const page = this.getTab(tabId).pages.find(tree => tree.page?.id === pageId)
    if (!page?.page) throw new Error('Terminal tab is no longer open')
    return page
  }

  renamePage(target: PageTarget, name: string) {
    const page = this.page(target)
    const label = terminalName(name, 'Tab')
    if (this.getTab(target.tabId).pages.some(tree => tree !== page && tree.page?.name === label)) {
      throw new Error('This workspace already has a tab with that name')
    }
    page.page!.name = label
    this.changed()
  }

  closePage(target: PageTarget, sessionIds: string[]) {
    const panes = [...terminalPanes(this.page(target))]
    // Never terminate a newly added split that was absent from the confirmation.
    if (!Array.isArray(sessionIds) || sessionIds.length !== panes.length ||
        panes.some((pane, i) => pane.sessionId !== sessionIds[i])) {
      throw new Error('Terminal tab changed. Review its sessions before closing it.')
    }
    for (const pane of panes) this.killSession(pane.sessionId)
  }

  split({ target, direction, name, cwd, taskId }: PaneSplit) {
    if (!splitDirections.includes(direction)) throw new Error('Split direction must be right, left, up, or down')
    const id = 'sessionId' in target ? this.sessions.info(target.sessionId).paneId : target.paneId
    const { tab, page, leaf } = this.requirePane(id)
    const added = { kind: 'terminal', id: randomUUID(), sessionId: randomUUID() } as const
    const before = direction === 'left' || direction === 'up'
    const original: Leaf = { kind: 'terminal', id: leaf.id, sessionId: leaf.sessionId }
    const split: PaneTree = {
      kind: 'split', id: randomUUID(), direction: direction === 'left' || direction === 'right' ? 'horizontal' : 'vertical',
      first: before ? added : original, second: before ? original : added,
    }
    const pages = [...tab.pages]
    pages[page] = { ...replacePane(pages[page], id, split)!, page: pages[page].page }
    const updated = { ...tab, pages }
    const source = this.sessions.info(leaf.sessionId)
    const task = taskId ?? source.taskId ?? null
    this.spawn(updated, added, task, this.workingDirectory(task, cwd, source.initialCwd), name)
    if (task && !taskId) this.inheritTask(added.sessionId)
    return this.describe(updated, added)
  }

  openSession(sessionId: string, tabId?: string) {
    const session = this.sessions.info(sessionId)
    const existing = this.findPane(session.paneId)
    if (existing) return this.describe(existing.tab, existing.leaf)
    const leaf: Leaf = { kind: 'terminal', id: session.paneId, sessionId }
    const target = tabId === undefined ? undefined : this.tabs.get(tabId)
    const root = this.rootTask(session.taskId ?? this.sessions.restoring(sessionId)?.taskId)
    const pageName = this.agentPageName(sessionId)
    let tab: Workspace
    if (target && this.panes(target).some(pane =>
      this.rootTask(pane.taskId ?? this.sessions.restoring(pane.sessionId)?.taskId) === root)) {
      // A detached pane's old number may have been reused in this workspace.
      const panes = this.panes(target)
      if (/^[1-9]\d*$/.test(session.name) && panes.some(p => p.name === session.name)) {
        this.sessions.rename(sessionId, nextNumberedName(panes))
      }
      tab = { ...target, pages: [...target.pages, newPage(target.pages, leaf, pageName)] }
    } else {
      tab = this.newTab(leaf, undefined, pageName)
    }
    this.tabs.set(tab.id, tab)
    this.changed()
    return this.describe(tab, leaf)
  }

  private removePane({ tab, page, leaf }: ReturnType<Layout['requirePane']>) {
    const pages = [...tab.pages]
    const rest = replacePane(pages[page], leaf.id, null)
    if (rest) pages[page] = { ...rest, page: pages[page].page }
    else pages.splice(page, 1)
    if (!pages.length) {
      this.tabs.delete(tab.id)
      return
    }
    const primarySessionId = tab.primarySessionId === leaf.sessionId
      ? terminalPanes(pages[0]).next().value!.sessionId : tab.primarySessionId
    this.tabs.set(tab.id, { ...tab, pages, primarySessionId })
  }

  closePane(paneId: string) {
    this.removePane(this.requirePane(paneId))
    this.changed()
  }

  killSession(sessionId: string) {
    const existing = this.findPane(this.sessions.info(sessionId).paneId)
    if (existing) this.removePane(existing)
    this.sessions.kill(sessionId)
  }

  checkLink(target: PaneLink, taskId?: string) {
    const { sessionId, paneId, tabId } = target
    const session = this.sessions.info(sessionId)
    if (session.processStatus !== 'running' || session.paneId !== paneId || this.requirePane(paneId).tab.id !== tabId) {
      throw new Error('The selected terminal has closed or moved. Select it again.')
    }
    if (session.taskId && session.taskId !== taskId) throw new Error('Terminal is already linked to another Task')
  }

  assignTask(sessionId: string, taskId: string | undefined, expectedTask?: string) {
    const session = this.sessions.info(sessionId)
    const previous = session.taskId
    if (taskId !== undefined) this.tasks.get(taskId)
    this.sessions.assignTask(sessionId, taskId, expectedTask)
    this.inherited.delete(session)
    if (previous !== taskId) this.changed()
  }

  renameTab(tabId: string, name: string) {
    this.getTab(tabId).name = terminalName(name, 'Workspace')
    this.changed()
  }

  closeTab(tabId: string) {
    this.getTab(tabId)
    this.tabs.delete(tabId)
    this.changed()
  }

  focus(target: { tabId: string } | { paneId: string }): LayoutFocus {
    if ('paneId' in target) {
      const { tab, leaf } = this.requirePane(target.paneId)
      return { tabId: tab.id, paneId: leaf.id, taskId: this.sessions.info(leaf.sessionId).taskId ?? null }
    }
    const tab = this.getTab(target.tabId)
    return { tabId: tab.id, taskId: this.workspaceTask(tab) }
  }
}
