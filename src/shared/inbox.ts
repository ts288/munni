import type { PaneLink } from './types'

export type InboxCaller = Pick<PaneLink, 'sessionId' | 'paneId' | 'agent'> & { taskId: string }

export interface Report {
  id: number
  fromTaskId: string
  fromSessionId: string
  toTaskId: string
  at: number
  text: string
  key?: string
  ackedAt?: number
}

export interface InboxPage {
  messages: Report[]
  more: boolean
  timedOut?: boolean
}

export const defaultWaitSeconds = 120
export const maxWaitSeconds = 3600
export const maxReportBytes = 8192
