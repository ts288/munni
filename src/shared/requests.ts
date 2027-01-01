import type { AgentIdentity, PaneLink } from './types'

export const requestKinds = ['change', 'investigation', 'operation'] as const
export const requestStates = ['in_progress', 'blocked', 'review', 'completed', 'interrupted'] as const
export type RequestState = typeof requestStates[number]
export type RequestKind = typeof requestKinds[number]

export interface RequestGroup {
  id: string
  title: string
}
export interface RequestCatalog {
  revision: number
  groups: RequestGroup[]
  items: {
    id: string
    title: string
    groupId: string | null
    status: RequestState
    kind: RequestTurn['kind']
    sameConversation: boolean
    canContinue: boolean
  }[]
}
export interface RequestCaller {
  link: PaneLink
  ticket?: string
}
export interface RequestStart extends RequestCaller {
  revision: number
  title: string
  kind: RequestKind
  groupId?: string
  newGroup?: string
  itemId?: string
}
export interface RequestResult {
  reason?: string
  verification?: string
  status: RequestState
  summary: string
  test?: 'passed' | 'failed'
  deploy?: 'deployed' | 'failed'
}
export type RequestUpdate = RequestResult & { link: PaneLink; id: string }
export interface RequestGit {
  head?: string
  branch?: string
  previousHead?: string
  files: string[]
  count: number
  ahead?: number
}
export interface RequestTurn {
  id: string
  subject: string
  kind: RequestKind | 'discussion' // Earlier boards also recorded conversation-only turns.
  thread: string
  turnId?: string
  sessionId: string
  provider: AgentIdentity['provider']
  taskId?: string
  at: number
  status: RequestState
  manualStatus?: boolean
  summary?: string
  reason?: string
  verification?: string
  test?: RequestResult['test']
  deploy?: RequestResult['deploy']
  git?: RequestGit
}
export interface RequestItem {
  id: string
  title: string
  groupId?: string
  turns: RequestTurn[]
}
export type CommitOwner = { requestId: string; taskId?: never } | { taskId: string; requestId?: never }
export type RegisterCommit = CommitOwner & { link: PaneLink; sha: string; worktreeId: string }
export type CommitLink = CommitOwner & {
  repoId: string
  repository: string
  sha: string
  title: string
  time: number
}
export interface RequestBoard {
  commitLinks?: CommitLink[]
  tabId: string
  enabled: boolean
  revision: number
  groups: RequestGroup[]
  items: RequestItem[]
}
export type BoardChange = BoardEdit & { tabId: string; revision: number }
export type BoardEdit =
  | { action: 'createGroup'; title: string; itemId?: string }
  | { action: 'renameGroup'; id: string; title: string }
  | { action: 'removeGroup'; id: string }
  | { action: 'move'; id: string; groupId: string | null }
  | { action: 'record'; enabled: boolean }
  | { action: 'status'; id: string; status: RequestState }
  | { action: 'rename'; id: string; title: string }
  | { action: 'split'; id: string; turnId: string }
  | { action: 'merge'; id: string; target: string }
  | { action: 'remove'; id: string }

// Best-effort removal of code, links and common credentials in agent reports.
export function brief(text: string, limit = 72) {
  if (typeof text !== 'string') return ''
  return text.slice(0, 1024).replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/(?:https?:\/\/|www\.)\S+|\S+@\S+\.\S+|(?:^|\s)\/[\w.\-/]+/gi, ' ')
    .replace(/(?:[\w.-]*(?:token|password|secret|api[_-]?key)|비밀번호|토큰|암호|bearer|authorization)\s*[:=]?\s*.*/gi, ' ')
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)\S+|[a-z0-9_+\/-]{24,}={0,2}/gi, ' ')
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit)
}
