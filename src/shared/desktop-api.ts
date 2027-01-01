import type { QuickSettings, QuickTarget, ChatSnapshot, ChatEdit, ChatView, ChatResponse, RequestTarget } from './quick'
import type { RequestBoard, BoardChange } from './requests'
import type { WorktreeApi } from './git'
import type { Work, Evidence } from './work'
import type { Plan, PlanReview, PlanTarget, TestRemoval } from './plan'
import type { ServerEvent } from './protocol'
import type { Choices, WorkerExecution } from './worker-execution'
import type {
  ConnectionState, LayoutSnapshot, PageTarget, PaneInfo, PaneLink, PaneSplit, ServerSettings, TabCreate,
  TaskChoice, TaskSummary, TerminalFrame, TerminalInput, Theme, WorkspaceResult,
} from './types'

export interface CodexStatus { enabled: boolean; error?: string }
export interface DesktopSettings extends ServerSettings { codex: CodexStatus; quick: QuickSettings }

export interface MunniApi {
  quick: {
    isWindow: boolean
    create(tabId: string): Promise<PaneInfo>
    view(view?: ChatView): Promise<void>
    read(view: ChatView, recover?: boolean): Promise<ChatSnapshot>
    edit(input: ChatEdit): Promise<void>
    send(input: ChatEdit): Promise<void>
    stop(input: ChatEdit, stopVersion: number): Promise<void>
    respond(input: ChatResponse): Promise<void>
    requestPane(input: RequestTarget): Promise<void>
    presented(view: ChatView, token: string, version: string): Promise<void>
    summary(input: QuickTarget & { taskId: string }): Promise<{ conversationRef?: string; resume?: import('./context-recovery').Resume } | null>
    onChanged(listener: (id: string) => void): () => void
    onPredicting(listener: (running: boolean) => void): () => void
    open(): Promise<void>
    shortcut(): Promise<string>
    reveal(paneId?: string, terminal?: boolean): Promise<void>
    onReveal(listener: (target: {paneId: string; terminal: boolean}) => void): () => void
    onOpen(listener: () => void): () => void
  }
  settings: {
    onOpen(listener: (info: DesktopSettings) => void): () => void
    setQuick(settings: QuickSettings): Promise<QuickSettings>
    setCodexEnabled(enabled: boolean): Promise<CodexStatus>
    setTheme(theme: Theme): Promise<void>
    testNotification(kind: 'waiting' | 'done'): Promise<string>
    onNotificationError(listener: (message: string) => void): () => void
  }
  git: WorktreeApi
  ready(): Promise<string | undefined>
  requests: {
    show(tabId: string): Promise<RequestBoard | undefined>
    change(change: BoardChange): Promise<RequestBoard>
  }
  work: {
    show(taskId: string, before?: number): Promise<Work>
    evidence(taskId: string, seq: number): Promise<Evidence>
  }
  plans: {
    choices(taskId: string): Promise<Choices>
    choose(taskId: string, key: string, value: WorkerExecution | null): Promise<Choices>
    show(taskId: string): Promise<Plan | null>
    review(request: PlanReview): Promise<void>
    revise(requests: PlanReview[]): Promise<void>
    dev(input: import('./dev').DevInput): Promise<import('./dev').DevStatus>
    devFix(request: PlanTarget & { body: string }): Promise<void>
    implement(request: PlanTarget): Promise<void>
    removeTest(request: TestRemoval): Promise<void>
  }
  tasks: {
    get(id: string): Promise<TaskSummary>
    list(): Promise<TaskChoice[]>
    openWorkspace(taskId: string): Promise<WorkspaceResult>
    link(pane: PaneLink, taskId: string): Promise<void>
    create(pane: PaneLink, title: string, projectId: string, requestId?: string): Promise<void>
  }
  terminal: {
    onCloseShortcut(listener: () => void): () => void
    seen(sessionId: string, version: number): Promise<void>
    attach(sessionId: string): Promise<void>
    frame(sessionId: string): Promise<TerminalFrame>
    openLink(sessionId: string, href: string): Promise<void>
    detach(sessionId: string): Promise<void>
    input(sessionId: string, input: TerminalInput): Promise<void>
    resize(sessionId: string, cols: number, rows: number, width: number, height: number): Promise<void>
    rename(sessionId: string, name: string): Promise<void>
    kill(sessionId: string): Promise<void>
    onDirty(sessionId: string, listener: () => void): () => void
    onChanged(listener: (event: Exclude<ServerEvent, { event: 'session.output' }> | undefined) => void): () => void
  }
  layout: {
    pair(pane: PaneLink, code: string): Promise<void>
    snapshot(watch?: boolean): Promise<LayoutSnapshot>
    createTab(options: Pick<TabCreate, 'taskId'>): Promise<PaneInfo>
    addPage(tabId: string): Promise<PaneInfo>
    renamePage(target: PageTarget, name: string): Promise<void>
    closePage(target: PageTarget, sessionIds: string[]): Promise<void>
    splitPane(input: PaneSplit): Promise<PaneInfo>
    openSession(sessionId: string, tabId?: string): Promise<PaneInfo>
    reconnectTask(taskId: string, tabId: string): Promise<PaneInfo>
    renameTab(tabId: string, name: string): Promise<void>
    closeTab(tabId: string): Promise<void>
  }
  server: {
    status(): Promise<ConnectionState>
    reconnect(): Promise<void>
    onConnectionChanged(listener: (state: ConnectionState) => void): () => void
  }
  clipboard: {
    read(): Promise<string>
    copy(text: string): Promise<void>
  }
}
