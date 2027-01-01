import type { PaneLink } from './types'

export type WorkerReport = Pick<PaneLink, 'sessionId' | 'paneId' | 'agent'> & {
  taskId: string
  groupId?: string
  text: string
  key: string
}

export const maxReportBytes = 8192
