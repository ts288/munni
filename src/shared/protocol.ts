import type { ChatResponse, ChatStop, QuickAgent, QuickSnapshot, QuickTarget, QuickSend, RequestTarget } from './quick'
import type { CommitLink, RegisterCommit, BoardChange, RequestBoard, RequestCaller, RequestCatalog, RequestStart, RequestUpdate } from './requests'
import type { Activity, Evidence, Note, TestReport, Work } from './work'
import type { SessionReview, SessionCaller, CloseSelection, CloseResult } from './session-close'
import type { WorkerReport } from './inbox'
import type { Plan, TestPlan } from './plan'
import type { WorkerExecution } from './worker-execution'
import type {
  SessionControl, Attachment, TerminalOutput, TerminalSession, TaskCreate, TaskPatch, TaskView, TaskStatus,
  LayoutSnapshot, LayoutFocus, PaneInfo, PaneLink, CurrentPane, PageTarget, PaneSplit, TabCreate, TabInfo, TerminalOptions,
  AgentSignal, AgentState, AgentIdentity, AgentStart, AgentResume, PairRequest, TaskChoice, WorkspaceResult,
} from './types'

export const protocolVersion = 4
export interface ServerInfo {
  protocolVersion: number
  buildVersion: string
  pid: number
  startedAt: number
}

const restart = 'Stopping the server ends all sessions. Save your work, quit Munni, run npm run server:stop in the Munni project and reopen the app.'

export function checkServer(info: ServerInfo | undefined) {
  if (info?.protocolVersion !== protocolVersion) {
    throw new Error(`Incompatible Munni server protocol (${info?.protocolVersion ?? 'unversioned'}, expected ${protocolVersion}). ${restart}`)
  }
  return info
}

// Internal PTY launcher only. Prompts stay with the TUI, never in server requests.
export interface CodexInvocation {
  sessionId: string
  paneId: string
  capability: string
  purpose: 'direct' | 'worker' | 'quick' | 'restore'
  executable: string
  path: string
  home?: string
  codexHome?: string
  cwd: string
  mode: 'start' | 'resume' | 'fork'
  threadId?: string
  model?: string
  effort?: string
  approval?: string
  sandbox?: string
  roots: string[]
}

export interface Methods {
  'codex.launch': [CodexInvocation, { remote: string; threadId: string }]
  'plan.report': [WorkerReport, { id: number; created: boolean }]
  'work.discuss': [{ taskId: string; revision: number; link: PaneLink; groupId?: string; edit: import('./discussion').DiscussionEdit }, import('./discussion').Discussion]
  'work.show': [{ taskId: string; since?: number; before?: number; scope?: { workspaceId:string; conversationRef:string } }, Work]
  'work.add': [Note & { link?: PaneLink }, Activity]
  'work.evidence': [{ taskId: string; seq: number }, Evidence]
  'test.record': [TestReport, Activity]
  'plan.devFix': [import('./plan').PlanTarget & { body: string }, undefined]
  'plan.review': [import('./plan').PlanReview, undefined]
  'plan.revise': [import('./plan').PlanReview[], undefined]
  'plan.implement': [import('./plan').PlanTarget, undefined]
  'plan.implementAssigned': [import('./plan').PlanTarget, undefined]
  'plan.show': [{ taskId: string }, Plan | null]
  'plan.launch': [{ taskId: string; workerId: string; revision: number; link: PaneLink },
    (PaneInfo & WorkerExecution & { reused?: boolean }) | (PaneInfo & { reused: true; restored: true })]
  'plan.dispatch': [{ taskId: string; workerId: string; revision: number; link: PaneLink; sessionId: string }, { sessionId: string; revision: number; turnId?: string }]
  'plan.tests': [{ taskId: string }, TestPlan[]]
  'plan.update': [{ taskId: string; plan: unknown; reason?: string; link?: PaneLink }, Plan]
  'plan.confirm': [{ taskId: string; revision: number }, Plan]
  'plan.confirmAssigned': [{ taskId: string; revision: number; link?: PaneLink; groupId?: string; dependencies?: Record<string, string[]> }, Plan]
  'plan.phaseStatus': [{ taskId: string; phaseId: string; status: TaskStatus; revision: number }, Plan]
  'plan.commitStatus': [{ taskId: string; commitId: string; status: TaskStatus; revision: number }, Plan]
  'session.inspect': [{ source: SessionCaller }, SessionReview]
  'session.close': [CloseSelection, CloseResult]
  'session.list': [undefined, TerminalSession[]]
  'session.create': [TerminalOptions & { taskId?: string; openInGui?: boolean; shellKey?: string }, TerminalSession]
  'session.rename': [SessionControl & { name: string }, undefined]
  'session.read': [SessionControl, string]
  'session.attach': [{ sessionId: string }, Attachment]
  'session.detach': [{ sessionId: string }, undefined]
  'session.composition': [{ sessionId: string; active: boolean }, undefined]
  'session.write': [SessionControl & { data: string }, undefined]
  'session.resize': [{ sessionId: string; cols: number; rows: number; width: number; height: number }, undefined]
  'session.kill': [SessionControl, undefined]
  'layout.snapshot': [{ watch?: boolean }, LayoutSnapshot]
  'layout.openSession': [{ sessionId: string; tabId?: string }, PaneInfo]
  'layout.reconnectTask': [{ taskId: string; tabId: string }, PaneInfo]
  'workspace.list': [undefined, TaskChoice[]]
  'workspace.open': [{ taskId: string }, WorkspaceResult]
  'pane.list': [{ tabId?: string }, PaneInfo[]]
  'pane.current': [{ sessionId: string; agent?: AgentIdentity }, CurrentPane]
  'agent.lookup': [AgentIdentity & { groupId?: string }, CurrentPane | null]
  'agent.pair': [AgentIdentity & { cwd: string }, PairRequest]
  'agent.accept': [{ link: PaneLink; code: string }, undefined]
  'quick.create': [{ tabId: string; agent: QuickAgent }, PaneInfo]
  'chat.read': [QuickTarget & { main: boolean; recover?: boolean }, import('./quick').ChatSource]
  'chat.send': [QuickSend & { main: boolean }, undefined]
  'chat.stop': [ChatStop & { main: boolean }, undefined]
  'chat.respond': [ChatResponse & { main: boolean }, undefined]
  'chat.requestPane': [RequestTarget & { main: boolean }, string]
  'quick.show': [QuickTarget, QuickSnapshot]
  'quick.send': [QuickSend, undefined]
  'agent.signal': [AgentStart & { signal: AgentSignal; groupId?: string; internal?: boolean; question?: boolean; turnId?: string; quickText?: string; transcriptPath?: string }, { ticket?: string; contextTask?: string } | undefined]
  'commit.register': [RegisterCommit, CommitLink]
  'requests.show': [{ tabId: string }, RequestBoard]
  'requests.change': [BoardChange, RequestBoard]
  'requests.list': [RequestCaller, RequestCatalog | { enabled: false }]
  'requests.start': [RequestStart, { id: string }]
  'requests.update': [RequestUpdate, undefined]
  'agent.seen': [{ sessionId: string; version: number }, undefined]
  'agent.bind': [AgentStart & { transcriptPath?: string; instructionsHash?: string }, ((AgentResume | { status: 'bound' }) & { includeSkills?: boolean }) | undefined]
  'agent.remember': [AgentIdentity & { taskId: string }, undefined]
  'pane.split': [PaneSplit, PaneInfo]
  'pane.focus': [{ paneId: string; reopen?: boolean }, boolean]
  'pane.close': [{ paneId: string }, undefined]
  'tab.list': [{ taskId?: string }, TabInfo[]]
  'tab.create': [TabCreate, PaneInfo]
  'tab.addPage': [TerminalOptions & { tabId: string }, PaneInfo]
  'page.rename': [PageTarget & { name: string }, undefined]
  'page.close': [PageTarget & { sessionIds: string[] }, undefined]
  'tab.rename': [{ tabId: string; name: string }, undefined]
  'tab.focus': [{ tabId: string }, boolean]
  'tab.close': [{ tabId: string }, undefined]
  'task.list': [{ projectId?: string }, TaskView[]]
  'task.get': [{ taskId: string }, TaskView]
  'task.show': [{ taskId: string }, { task: TaskView; children: TaskView[]; sessions: TerminalSession[] }]
  'task.create': [TaskCreate & { link?: PaneLink; requestId?: string }, TaskView]
  'task.update': [{ taskId: string; patch: TaskPatch; revision?: number }, TaskView]
  'task.delete': [{ taskId: string }, undefined]
  'task.attach': [{ taskId: string; sessionId: string; link?: PaneLink }, undefined]
  'task.detach': [{ taskId: string; sessionId: string }, undefined]
  'server.info': [{ desktop: string } | undefined, ServerInfo]
  'server.stop': [undefined, undefined]
}

// The desktop authenticates its connection once. CLI methods never gain
// desktop privileges by selecting a pane or subscribing to layout changes.
export const desktopMethods = new Set<keyof Methods>([
  'session.attach', 'session.detach', 'session.resize', 'session.composition',
  'chat.read', 'chat.send', 'chat.stop', 'chat.respond', 'chat.requestPane', 'quick.show', 'quick.send', 'quick.create',
  'plan.review', 'plan.revise', 'plan.devFix', 'plan.implement', 'plan.implementAssigned',
  'agent.accept', 'agent.seen', 'page.close', 'page.rename',
])

export type Request = {
  [M in keyof Methods]: { id: number; method: M; params: Methods[M][0] }
}[keyof Methods]

export type Response =
  | { id: number; ok: true; result?: unknown }
  | { id: number; ok: false; error: string }

export type ServerEvent =
  | { event: 'quick.changed'; sessionId: string }
  | { event: 'requests.changed'; tabId: string }
  | { event: 'plan.changed'; taskId: string; revision: number }
  | { event: 'task.changed' }
  | { event: 'work.changed'; taskId: string }
  | { event: 'layout.changed' }
  | ({ event: 'layout.focus' } & LayoutFocus)
  | { event: 'agent.state'; workspace?: string; sessionId: string; paneId: string; agent: AgentIdentity['provider']; name: string; state: AgentState }
  | { event: 'shell.state'; workspace?: string; sessionId: string; paneId: string; name: string; state: 'waiting' | 'done' }
  | { event: 'session.created'; sessionId: string; openInGui?: boolean }
  | { event: 'session.renamed' | 'session.exited' | 'session.removed'; sessionId: string }
  | ({ event: 'session.output' } & TerminalOutput)
