import type { SessionControl, TerminalSession, TaskStatus } from './types'

export type SessionCaller = NonNullable<SessionControl['source']>
export interface CloseCandidate {
  sessionId: string
  paneId: string
  pageId: string
  page: string
  pane: number
  split: boolean
  name: string
  cwd: string
  agent?: TerminalSession['agent']
  agentState?: TerminalSession['agentState']
  processStatus: TerminalSession['processStatus']
  taskId?: string
  task?: string
  status?: TaskStatus
  role: 'main' | 'worker' | 'terminal'
  warnings: string[]
}

export interface SessionReview {
  review: string
  workspaceId: string
  workspace: string
  caller: string
  candidates: CloseCandidate[]
  impact: string
}
export interface CloseSelection {
  source: SessionCaller
  review: string
  sessionIds: string[]
}
export interface CloseResult {
  closed: string[]
  retained: string[]
  failed: { sessionId: string; reason: string }[]
}
