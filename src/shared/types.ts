export const taskStatuses = ['pending', 'in_progress', 'completed', 'blocked'] as const
export type TaskStatus = typeof taskStatuses[number]

export interface Task {
  id: string
  revision: number
  projectId: string
  parentTaskId: string | null
  title: string
  description: string
  status: TaskStatus
  workingDirectory: string | null
  createdAt: number
  updatedAt: number
  completedAt?: number
}

export type TaskPatch = Partial<Pick<Task, 'title' | 'description' | 'status' | 'workingDirectory' | 'parentTaskId'>>
export type TaskCreate = TaskPatch & { title: string; projectId?: string; from?: string }
export type TaskView = Task & { effectiveWorkingDirectory: string }

export type TaskSummary = Pick<TaskView, 'id' | 'title' | 'effectiveWorkingDirectory'>
export type TaskChoice = TaskSummary & Pick<Task, 'projectId' | 'parentTaskId' | 'updatedAt' | 'status'> & {
  openTabId?: string
  historyOnly?: boolean
}
export type WorkspaceResult = { tabId: string; restored: boolean; warnings: string[] }
export type PaneLink = Pick<PaneInfo, 'sessionId' | 'paneId' | 'tabId'> & { agent?: AgentIdentity }

export interface SessionControl {
  sessionId: string
  shellKey?: string
  fromSessionId?: string
  source?: Pick<PaneLink, 'sessionId' | 'paneId' | 'agent'> & { taskId: string | null; groupId?: string }
}

export type AgentState = 'idle' | 'running' | 'waiting' | 'done' | 'error'
export type WaitKind = 'input' | 'permission' | 'question' | 'auth'
export type AgentSignal = 'submit' | 'permission' | 'stop' | 'interrupt'

export interface TerminalSession {
  id: string
  paneId: string
  name: string
  quick?: true
  agent?: 'codex' | 'claude'
  agentState?: AgentState
  agentVersion?: number
  agentWait?: { kind: WaitKind; since: number; running?: true; previousTurn?: true }
  agentCwd?: string
  conversationRef?: string
  initialCwd: string
  taskId?: string
  shell: string
  pid: number
  cols: number
  rows: number
  createdAt: number
  processStatus: 'running' | 'exited'
  exitCode: number | null
}

export const splitDirections = ['right', 'left', 'up', 'down'] as const
export type SplitDirection = typeof splitDirections[number]
export type Axis = 'horizontal' | 'vertical'

export type PaneTree =
  | { kind: 'terminal'; id: string; sessionId: string }
  | { kind: 'split'; id: string; direction: Axis; first: PaneTree; second: PaneTree }

// The protocol's "tab" is a workspace. A page is one tab in its terminal strip.
// Older servers and saved layouts only have the pane tree.
export type PageInfo = { id: string; name: string }
export type TerminalPage = PaneTree & { page?: PageInfo }
export type PageTarget = { tabId: string; pageId: string }

export interface TerminalTab {
  id: string
  name: string
  primarySessionId: string
  taskId: string | null
  pages: TerminalPage[]
}

export interface PaneInfo {
  paneId: string
  tabId: string
  sessionId: string
  taskId: string | null
  name: string
}

export type CurrentPane = Omit<PaneInfo, 'tabId'> & {
  tabId: string | null
  initialCwd: string
  taskCwd: string | null
}

export type TabInfo = { tabId: string; name: string; taskId: string | null; panes: PaneInfo[] }
export type AgentIdentity = { provider: NonNullable<TerminalSession['agent']>; conversationId: string }
export type AgentStart = AgentIdentity & {
  sessionId: string; paneId: string; source?: 'startup' | 'resume' | 'clear' | 'fork' | 'compact'; cwd?: string
}
export type AgentResume = { status: 'restored' | 'conflict'; taskId: string }
export type PairRequest = { provider: AgentIdentity['provider']; code: string; cwd: string; expiresAt: number }
export type LayoutSnapshot = {
  tabs: TerminalTab[]
  sessions: TerminalSession[]
  pairing?: PairRequest[]
  resumableTasks?: string[]
  incompleteRestore?: boolean
}
export type TerminalOptions = { name?: string; cwd?: string }
export type TabCreate = TerminalOptions & { taskId?: string; fromCwd?: string }
export type PaneTarget = { paneId: string } | { sessionId: string }
export type PaneSplit = TerminalOptions & { target: PaneTarget; direction: SplitDirection; taskId?: string }
export type LayoutFocus = { tabId: string; paneId?: string; taskId: string | null }

export interface TerminalOutput {
  sessionId: string
  sequence: number
  data: string
}

export interface ReplaySize {
  offset: number
  cols: number
  rows: number
}

export interface Attachment {
  sequence: number
  history: string
  historySizes?: ReplaySize[]
  cols: number
  rows: number
}

export type Connection = 'connecting' | 'connected' | 'disconnected'

export interface ConnectionState {
  status: Connection
  serverBuild?: string
  error?: string
}

export interface TextRun {
  text: string
  href?: string
  width: number
  fg: number
  bg: number
  flags: number
}

export interface TerminalFrame {
  lines: TextRun[][]
  /** Absent in scrollback or when the foreground program has not requested reports. */
  mouseTracking?: 'click' | 'drag' | 'motion'
  /** Rows whose text continues on the next row without a newline. */
  wraps?: number[]
  x: number
  y: number
  cursor: boolean
  background: number
  total: number
  offset: number
}

export type TerminalMouse = {
  kind: 'mouse'
  action: 'press' | 'release' | 'move'
  /** DOM button number, or -1 for motion without a pressed button. */
  button: -1 | 0 | 1 | 2
  x: number
  y: number
  mods: number
}

export type TerminalInput =
  | TerminalMouse
  | { kind: 'composition'; active: boolean }
  | { kind: 'key'; code: string; text: string; mods: number }
  | { kind: 'wheel'; delta: number; x: number; y: number; mods: number }

export type Theme = 'light' | 'dark'
export interface ServerSettings { message: string; detail: string; notification?: string }
