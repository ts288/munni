import type { AgentIdentity, PaneInfo } from './types'

export type QuickAgent = AgentIdentity['provider']
export type QuickPosition = 'bottom-left' | 'bottom-center' | 'bottom-right'
export type QuickSettings = { agent: QuickAgent; position: QuickPosition }
export type QuickTarget = Pick<PaneInfo, 'sessionId' | 'paneId' | 'tabId'>
export type QuickMessage = { role: 'user' | 'assistant'; text: string }
export type QuickSnapshot = {
  conversation: string
  messages: QuickMessage[]
  state: 'starting' | 'unavailable' | 'ready' | 'running' | 'waiting' | 'error' | 'done'
}
export type QuickSend = QuickTarget & { conversation: string; text: string }

// Hand-offs have their own plan and activity records. Exclude them both
// from live prompt hooks and from restored provider transcripts.
export function internalPrompt(text: string) {
  return /^(?:<munni[ >]|Munni (?:계획 검토 요청|계획 수정 요청|계획대로 구현 요청|구현 위임|Dev 환경 수정 요청) ·)/i.test(text.trimStart())
}
