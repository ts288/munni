import type { AgentIdentity, PaneInfo } from './types'

export type QuickAgent = AgentIdentity['provider']
export type QuickPosition = 'bottom-left' | 'bottom-center' | 'bottom-right'
export type QuickSettings = { agent: QuickAgent; position: QuickPosition; prediction?: boolean; shareDraft?: boolean }
export type QuickTarget = Pick<PaneInfo, 'sessionId' | 'paneId' | 'tabId'>
export type RequestDecision = 'accept' | 'decline' | 'cancel'
export type RequestQuestion = {
  title: string
  options: { label: string; description?: string }[]
  free: boolean
}
export type AgentRequestCard = {
  ref: string
  at?: number
  messageIndex?: number
  name: string
  paneId: string
  own: boolean
  kind: 'command' | 'file' | 'permissions' | 'confirmation' | 'questions' | 'async' | 'terminal'
  details: string[]
  decisions?: RequestDecision[]
  questions?: RequestQuestion[]
  blocking: boolean
  sending?: boolean
}
export type RequestTarget = QuickTarget & { conversation: string; ref: string }
export type RequestAnswer = { decision: RequestDecision } | { answers: string[] }
export type ChatResponse = RequestTarget & { answer: RequestAnswer }
// Informational rows never enter the model transcript or carry a response handle.
export type WorkerCompletion = {
  kind: 'completed'
  key: string
  at: number
  name: string
  title: string
}
export type AnsweredQuestion = {
  kind: 'answered'
  key: string
  at: number
  name: string
  own: boolean
  titles: string[]
  messageIndex?: number
}
export type ChatActivity = WorkerCompletion | AnsweredQuestion
export type QuickMessage = {
  role: 'user' | 'assistant'
  text: string
  at?: number
  itemId?: string
  turnId?: string
  final?: boolean
  confirmed?: boolean
  logs?: string[]
}
export type QuickSnapshot = {
  conversation: string
  requests?: AgentRequestCard[]
  activity?: ChatActivity[]
  workerRunning?: boolean
  messages: QuickMessage[]
  complete?: { turnId: string; version: string }
  terminalConfirmed?: boolean
  historyError?: boolean
  submitted?: string
  pending?: boolean
  stopVersion?: number
  steerVersion?: number
  state: 'starting' | 'unavailable' | 'ready' | 'running' | 'waiting' | 'error' | 'done'
}
export type ChatSource = QuickSnapshot & {
  terminalSubmitAt?: number
  threadId?: string
  taskId?: string
  quick?: boolean
  unconfirmed?: string
  received?: string[]
  connected?: boolean
  conversationRef?: string
}
export type QuickSend = QuickTarget & { sendId?: string; conversation: string; text: string; steerVersion?: number }
export const uncertainDelivery = '전송 결과를 확인하지 못했어요. 다시 보내기 전에 터미널을 확인해 주세요.'
export type ChatStop = QuickTarget & { conversation: string; stopVersion: number }

// Hand-offs have their own plan and activity records. Exclude them both
// from direct prompt tracking and from the projected provider history.
export function internalPrompt(text: string) {
  if (text.trimStart().startsWith('<send_user_message_question_reply>')) return true
  return /^(?:<(?:munni|subagent_notification|task_notification|system-reminder|environment_context|turn_aborted)[\s>]|Munni (?:계획 검토 요청|계획 수정 요청|계획대로 구현 요청|구현 위임|Dev 환경 수정 요청) ·)/i.test(
    text.trimStart()
  )
}

export type Editor = {
  text: string
  start: number
  end: number
  revision: number
  composing: boolean
  memo: string
}
// The renderer and main process advance together even if the user starts
// typing the next draft before the send IPC completes.
export function afterSend(editor: Editor): Editor {
  return { text: '', start: 0, end: 0, composing: false, memo: editor.memo, revision: editor.revision + 1 }
}
export type Suggestion = { intent: string; text: string; reference: boolean }
export type ChatView = QuickTarget & { mode: 'terminal' | 'chat' }
export type ChatSnapshot = QuickSnapshot & {
  pendingText?: string
  unsentText?: string
  deliveryUncertain?: boolean
  editor: Editor
  lease?: number
  suggestion?: Suggestion
  previous?: string
  conversationRef?: string
}
export type ChatEdit = QuickTarget & {
  conversation: string
  lease: number
  steerVersion?: number
  editor: Editor
  action?: 'dismiss' | 'accept' | 'shown' | 'delete' | 'restore'
}
