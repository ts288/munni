import { randomUUID } from 'node:crypto'
import { CodexAppError } from '../runtime/codex-app'
import type { CodexEvent } from '../runtime/codex-live'
import type { AgentRequestCard, AnsweredQuestion, QuickMessage, RequestAnswer, RequestDecision, RequestQuestion } from '../shared/quick'
import type { CodexRuntime, CodexSession } from './codex-runtime'

type Fields = Record<string, unknown>
type Description = Omit<AgentRequestCard, 'ref' | 'name' | 'paneId' | 'own' | 'sending'>
type Form = Description & { result?: (answer: RequestAnswer) => object }
type Pending = {
  ref: string
  at: number
  turnId: string | null
  itemId?: string
  questionCount?: number
  event?: CodexEvent
  form: Form
  sending?: boolean
}
type Thread = {
  turn?: string
  ended: Map<string, boolean>
  resolved: Set<string | number>
  // A reply can arrive before its form. Retain only the lowest answered
  // field index, so an out-of-range TUI reply cannot retire that form.
  answered: Map<string, number>
  retired: Set<string>
  history: Map<string, { key: string; at: number; titles: string[]; itemId?: string; turnId: string | null }>
  files: Map<string, string[]>
  pending: Map<string, Pending>
}
type Access = (viewer: CodexSession, owner: CodexSession) => { name: string; paneId: string } | undefined

function object(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 32000 &&
    !/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(value)
}
function stale(): never {
  throw new Error('요청이 끝났거나 대화가 바뀌었어요. 원래 터미널을 확인해 주세요.')
}
function invalid(): never {
  throw new Error('원래 요청의 선택지와 입력 내용을 확인해 주세요.')
}
const terminal = (blocking = true): Form => ({ kind: 'terminal', details: [], blocking })
const decisions: RequestDecision[] = ['accept', 'decline', 'cancel']

// Reject incomplete projections instead of making a truncated command, path
// or unknown permission look like something the user has reviewed.
function approval(kind: Description['kind'], details: string[], choices: RequestDecision[],
  encode: (decision: RequestDecision) => object = decision => ({ decision })): Form {
  if (!choices.length || !details.length || !details.every(text) || details.join('').length > 32000) return terminal()
  return {
    kind, details, decisions: choices, blocking: true,
    result(answer) {
      if (!object(answer) || !('decision' in answer) || !choices.includes(answer.decision)) return invalid()
      return encode(answer.decision)
    },
  }
}

function permissionDetails(profile: unknown) {
  if (!object(profile) || Object.keys(profile).some(k => k !== 'network' && k !== 'fileSystem')) return
  const { network, fileSystem: fs } = profile
  const details: string[] = []
  if (network != null) {
    if (!object(network) || network.enabled !== true || Object.keys(network).length !== 1) return
    details.push('네트워크 접근 허용')
  }
  if (fs != null) {
    if (!object(fs) || Object.keys(fs).some(k => !['read', 'write', 'entries'].includes(k))) return
    for (const [paths, label] of [[fs.read, '읽기'], [fs.write, '쓰기']] as const) {
      if (paths == null) continue
      if (!Array.isArray(paths) || !paths.every(text)) return
      for (const path of paths) details.push(label + ' · ' + path)
    }
    if (fs.entries != null) {
      if (!Array.isArray(fs.entries)) return
      for (const entry of fs.entries) {
        if (!object(entry) || !object(entry.path) || entry.path.type !== 'path' || !text(entry.path.path) ||
            (entry.access !== 'read' && entry.access !== 'write')) return
        details.push((entry.access === 'read' ? '읽기' : '쓰기') + ' · ' + entry.path.path)
      }
    }
  }
  return details.length ? [...new Set(details)] : undefined
}

function questions(raw: unknown, asynchronous: boolean) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 32) return
  const ids = new Set<string>()
  const fields: RequestQuestion[] = []
  for (const q of raw) {
    if (!object(q)) return
    const title = asynchronous ? q.title : q.question
    if (!text(title) || q.isSecret) return
    if (!asynchronous) {
      if (!text(q.id) || ids.has(q.id)) return
      ids.add(q.id)
    }
    if (q.options != null && !Array.isArray(q.options)) return
    const options: RequestQuestion['options'] = []
    for (const option of q.options ?? []) {
      const choice = asynchronous ? { label: option } : option
      if (!object(choice) || !text(choice.label) || options.length >= 50) return
      options.push({ label: choice.label, description: text(choice.description) ? choice.description : undefined })
    }
    fields.push({ title, options, free: asynchronous || !options.length || q.isOther === true })
  }
  if (JSON.stringify(fields).length > 64000) return
  return { fields, ids: [...ids] }
}

function answers(fields: RequestQuestion[], answer: RequestAnswer) {
  if (!object(answer) || !('answers' in answer) || !Array.isArray(answer.answers) ||
      answer.answers.length !== fields.length || answer.answers.join('').length > 32000) return invalid()
  return fields.map(({ options, free }, i) => {
    const value = answer.answers[i]
    if (!text(value) || (!free && !options.some(o => o.label === value))) return invalid()
    return value
  })
}

function rpcForm({ method, params: p }: CodexEvent, paths?: string[]): Form {
  const details: string[] = []
  if (p.reason != null && !text(p.reason)) return terminal()
  if (text(p.reason)) details.push(p.reason)
  if (p.environmentId != null) {
    if (!text(p.environmentId)) return terminal()
    details.push('실행 환경 · ' + p.environmentId)
  }
  if (method === 'mcpServer/elicitation/request') {
    const schema = p.requestedSchema
    // An empty object is a confirmation. A URL, verification challenge or
    // additional field requires the original client's dedicated flow.
    if (p.mode !== 'form' || !text(p.serverName) || !text(p.message) || !object(schema) ||
        schema.type !== 'object' || !object(schema.properties) || Object.keys(schema.properties).length ||
        (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.length)) ||
        Object.keys(schema).some(k => !['type', 'properties', 'required', '$schema'].includes(k))) return terminal()
    return approval('confirmation', [p.serverName, p.message, ...details], decisions,
      action => ({ action, content: action === 'accept' ? {} : null, _meta: null }))
  }
  if (!text(p.itemId) || !text(p.turnId)) return terminal()
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      if (p.kind !== undefined && p.kind !== 'command') return terminal()
      const network = p.networkApprovalContext
      if (network != null) {
        if (!object(network) || !text(network.protocol) || !text(network.host)) return terminal()
        details.push('네트워크 · ' + network.protocol + '://' + network.host)
      }
      if (p.command != null) {
        if (!text(p.command)) return terminal()
        details.unshift(p.command)
      } else if (!network) return terminal()
      if (p.cwd != null) {
        if (!text(p.cwd)) return terminal()
        details.push('실행 경로 · ' + p.cwd)
      }
      if (p.additionalPermissions != null) {
        const permissions = permissionDetails(p.additionalPermissions)
        if (!permissions) return terminal()
        details.push(...permissions)
      }
      const allowed = p.availableDecisions ?? decisions
      if (!Array.isArray(allowed)) return terminal()
      return approval('command', details, decisions.filter(d => allowed.includes(d)))
    }
    case 'item/fileChange/requestApproval': {
      if (paths) details.unshift(...paths)
      if (p.grantRoot != null) {
        if (!text(p.grantRoot)) return terminal()
        details.push('요청한 쓰기 범위 · ' + p.grantRoot)
      }
      if (!paths && !p.grantRoot) return terminal()
      return approval('file', details, decisions)
    }
    case 'item/permissions/requestApproval': {
      const permissions = p.permissions
      const scope = permissionDetails(permissions)
      if (!scope || !object(permissions) || !text(p.cwd)) return terminal()
      const grant = Object.fromEntries(Object.entries(permissions).filter(([, v]) => v != null))
      return approval('permissions', [...scope, '작업 경로 · ' + p.cwd, ...details], ['accept', 'decline'],
        decision => ({ permissions: decision === 'accept' ? grant : {}, scope: 'turn' }))
    }
    case 'item/tool/requestUserInput': {
      const blocking = p.isBlocking !== false
      const input = questions(p.questions, false)
      if (!input) return terminal(blocking)
      return {
        kind: 'questions', questions: input.fields, details: [], blocking,
        result(answer) {
          const values = answers(input.fields, answer)
          return { answers: Object.fromEntries(input.ids.map((id, i) => [id, { answers: [values[i]] }])) }
        },
      }
    }
    default: return terminal()
  }
}

// Codex 0.180.0 TUI AsyncQuestionReply / AnsweredQuestion. This is a user
// message, never a server RPC response. Keep the correlation ID server-side.
const open = '<send_user_message_question_reply>'
const close = '</send_user_message_question_reply>'
function asyncInput(itemId: string, fields: RequestQuestion[], answer: RequestAnswer) {
  const values = answers(fields, answer)
  const body = fields.map((field, i) => ({ answer: values[i], question: field.title, questionItemId: itemId }))
  return open + '\n' + JSON.stringify(body).replaceAll('<', '\\u003c') + '\n' + close
}

// The TUI serializes [tool, call ID, index]. Chat submissions use the bare
// agentMessage ID. Preserve the exact ID too for providers that expose it.
function* replied(content: unknown) {
  if (!Array.isArray(content)) return
  for (const part of content) {
    if (part?.type !== 'text' || typeof part.text !== 'string') continue
    const message = part.text.trim()
    if (!message.startsWith(open) || !message.endsWith(close)) continue
    let records
    try { records = JSON.parse(message.slice(open.length, -close.length)) } catch { continue }
    if (!Array.isArray(records)) continue
    for (const row of records) {
      if (!text(row?.questionItemId) || !text(row.question) || !text(row.answer)) continue
      yield { id: row.questionItemId, index: 0 }
      if (!row.questionItemId.startsWith('[')) continue
      try {
        const key = JSON.parse(row.questionItemId)
        if (Array.isArray(key) && key.length === 3 && key[0] === 'request_user_input_async' &&
            text(key[1]) && Number.isSafeInteger(key[2]) && key[2] >= 0) yield { id: key[1], index: key[2] }
      } catch { /* Treat a non-tuple identifier as opaque. */ }
    }
  }
}

function messageIndex(messages: QuickMessage[], turnId: string | null, itemId?: string) {
  if (!itemId) return
  const index = messages.findIndex(m => m.role === 'assistant' && m.turnId === turnId && m.itemId === itemId)
  return index >= 0 ? index : undefined
}

// Keep only validated question titles. Free text, secret fields, RPCs and
// worker transcript contents must never be copied into the owner's history.
function remember(state: Thread, request: Pending) {
  const { ref, at, turnId, event, form } = request
  const itemId = event ? undefined : request.itemId
  if (!form.questions || state.history.has(itemId ?? ref)) return false
  const titles = form.questions.map(q => q.title)
  state.history.set(itemId ?? ref, { key: ref, at, turnId, itemId, titles })
  if (state.history.size > 120) state.history.delete(state.history.keys().next().value!)
  return true
}

function filePaths(changes: unknown) {
  if (!Array.isArray(changes) || !changes.length) return
  const paths: string[] = []
  for (const change of changes) {
    if (!text(change?.path)) return
    const move = change.kind?.move_path
    if (move != null && !text(move)) return
    const action = change.kind?.type === 'delete' ? '삭제' : change.kind?.type === 'add' ? '추가' : '수정'
    paths.push(action + ' · ' + change.path + (move ? ' → ' + move : ''))
  }
  return paths
}

// A thread lease is unique even when its session, group or numeric request
// ID is reused. Only this registry retains the original server request.
export class CodexRequests {
  private readonly threads = new Map<CodexSession, Thread>()

  constructor(
    private runtime: Pick<CodexRuntime, 'session' | 'owner' | 'respond' | 'request'>,
    private access: Access,
    private changed: (owner: CodexSession, reason?: 'turn') => void,
    private canSend: (owner: CodexSession) => boolean,
  ) {}

  private current(member: CodexSession) {
    return !!member.threadId && this.runtime.session(member.sessionId) === member &&
      this.runtime.owner(member.threadId) === member
  }

  private state(owner: CodexSession) {
    let state = this.threads.get(owner)
    if (!state) {
      state = { ended: new Map(), resolved: new Set(), answered: new Map(), retired: new Set(),
        history: new Map(), files: new Map(), pending: new Map() }
      this.threads.set(owner, state)
    }
    return state
  }

  remove(owner: CodexSession) {
    const state = this.threads.get(owner)
    this.threads.delete(owner)
    // A detached worker may no longer have a live owner lookup.
    if (state?.pending.size || state?.history.size || state?.turn) this.changed(owner)
  }

  private visible(viewer: CodexSession, owner: CodexSession) {
    if (viewer.groupId !== owner.groupId || viewer.generation !== owner.generation ||
        !this.current(viewer) || !this.current(owner)) return
    return this.access(viewer, owner)
  }

  // A worker can keep running after its last request disappears. Use the
  // same live ownership check as the cards, without exposing its transcript.
  hasRunningWorker(viewer: CodexSession) {
    for (const [owner, state] of this.threads) {
      if (state.turn && owner !== viewer && this.visible(viewer, owner)) return true
    }
    return false
  }

  answeredQuestions(viewer: CodexSession, messages: QuickMessage[]) {
    const rows: AnsweredQuestion[] = []
    for (const [owner, state] of this.threads) {
      if (!state.history.size) continue
      const target = this.visible(viewer, owner)
      if (!target) continue
      for (const { key, at, turnId, itemId, titles } of state.history.values()) {
        const own = viewer === owner
        rows.push({ kind: 'answered', key, at, name: target.name, own, titles,
          messageIndex: own ? messageIndex(messages, turnId, itemId) : undefined })
      }
    }
    // Bound the aggregate across workers as well as the per-thread cache.
    const recent: AnsweredQuestion[] = []
    let remaining = 320_000
    for (const row of rows.sort((a, b) => b.at - a.at)) {
      remaining -= row.titles.reduce((n, title) => n + title.length, 0)
      if (remaining < 0 || recent.length === 120) break
      recent.push(row)
    }
    return recent.reverse()
  }

  // Bind the review to every outstanding request. Two prompts may have the
  // same kind and timestamp. Opaque references stay on this server.
  closeState(sessionId: string) {
    const owner = this.runtime.session(sessionId)
    const state = owner && this.current(owner) && this.threads.get(owner)
    if (state) return { turnId: state.turn, requests: [...state.pending.keys()] }
  }

  // Non-blocking questions and standalone approvals may have no live
  // turn signal. Keep their contents out of the layout snapshot.
  pendingWait(sessionId: string) {
    const owner = this.runtime.session(sessionId)
    const state = owner && this.threads.get(owner)
    if (!owner || !state?.pending.size || !this.visible(owner, owner)) return
    // A pending question must not hide an approval.
    let question: Pending | undefined
    for (const request of state.pending.values()) {
      if (request.event && request.event.method !== 'item/tool/requestUserInput')
        return { kind: 'permission', since: request.at } as const
      // A restored async form can precede a fresh question in insertion order.
      // Keep both cards, but derive the indicator from the active turn.
      if (!question || request.turnId === state.turn) question = request
    }
    if (question) return { kind: 'question', since: question.at,
      ...(state.turn && question.turnId !== state.turn && { previousTurn: true }) } as const
  }

  list(viewer: CodexSession, messages: QuickMessage[] = []) {
    const cards: AgentRequestCard[] = []
    for (const [owner, state] of this.threads) {
      if (!state.pending.size) continue
      const target = this.visible(viewer, owner)
      if (!target) continue
      for (const { ref, form, sending, turnId, itemId, at } of state.pending.values()) {
        const { kind, details, questions, decisions, blocking } = form
        cards.push({ ref, at, name: target.name, paneId: target.paneId, own: owner === viewer,
          messageIndex: owner === viewer && kind === 'async' ? messageIndex(messages, turnId, itemId) : undefined,
          kind, details, questions, decisions, blocking, sending })
      }
    }
    return cards
  }

  private find(viewer: CodexSession, ref: string) {
    for (const [owner, state] of this.threads) {
      const request = state.pending.get(ref)
      if (!request) continue
      const target = this.visible(viewer, owner)
      if (target) return { owner, state, request, target }
    }
    return stale()
  }

  pane(viewer: CodexSession, ref: string) {
    return this.find(viewer, ref).target.paneId
  }

  private item(state: Thread, turnId: string, item: unknown, historical = false, at = Date.now()) {
    if (!object(item)) return
    if (item.type === 'userMessage') {
      let changed = false
      for (const { id, index } of replied(item.content)) {
        state.answered.set(id, Math.min(index, state.answered.get(id) ?? Infinity))
        for (const r of state.pending.values()) if (!r.event && r.itemId === id && index < (r.questionCount ?? 0)) {
          remember(state, r)
          state.pending.delete(r.ref)
          changed = true
        }
      }
      return changed
    } else if (item.type === 'fileChange' && text(item.id) && turnId === state.turn) {
      if (historical && state.files.has(item.id)) return
      const paths = filePaths(item.changes)
      if (paths) state.files.set(item.id, paths)
      else state.files.delete(item.id)
      let changed = false
      for (const r of [...state.pending.values()]) {
        if (r.event?.method !== 'item/fileChange/requestApproval' || r.itemId !== item.id) continue
        const form = rpcForm(r.event, paths)
        if (JSON.stringify(form) === JSON.stringify(r.form)) continue
        // A click on the previous path summary must never accept a changed one.
        state.pending.delete(r.ref)
        const ref = randomUUID()
        state.pending.set(ref, { ...r, ref, form, sending: false })
        changed = true
      }
      return changed
    } else if (item.type === 'agentMessage' && text(item.id) && Array.isArray(item.questions) && item.questions.length &&
               (historical || !state.ended.has(turnId))) {
      for (const r of state.pending.values()) if (!r.event && r.itemId === item.id) return
      const ref = randomUUID()
      const input = questions(item.questions, true)
      const form: Form = input
        ? { kind: 'async', details: [], questions: input.fields, blocking: false }
        : terminal(false)
      const request = { ref, form, turnId, itemId: item.id, at, questionCount: item.questions.length }
      if ((state.answered.get(item.id) ?? Infinity) < request.questionCount) return remember(state, request)
      if (state.retired.has(item.id) || state.ended.get(turnId)) return
      state.pending.set(ref, request)
      return true
    }
  }

  private finish(state: Thread, id: string, cancelled: boolean) {
    state.ended.set(id, cancelled || state.ended.get(id) === true)
    if (state.turn === id) {
      state.turn = undefined
      state.resolved.clear()
      state.files.clear()
    }
    for (const r of state.pending.values()) {
      if (r.turnId !== id || (!r.event && !cancelled)) continue
      if (!r.event && r.itemId) state.retired.add(r.itemId)
      state.pending.delete(r.ref)
    }
  }

  // Read newest-first history only for structured questions and answers.
  // A page can never create an approval or recreate a retired RPC.
  history(owner: CodexSession, turns: { id: string; status: string; startedAt?: number; items: unknown[] }[]) {
    if (!this.current(owner)) return
    const state = this.state(owner)
    const before = state.pending.size
    const running = !!state.turn
    let updated = false
    const latest = turns[0]
    if (!state.turn && latest?.status === 'inProgress' && !state.ended.has(latest.id)) state.turn = latest.id
    // Index replies before forms, including replies made before interruption.
    // Never recreate an unanswered prompt belonging to a cancelled turn.
    for (const turn of turns) {
      if (!Array.isArray(turn?.items) || !text(turn.id)) continue
      for (const item of turn.items) {
        if (object(item) && item.type === 'userMessage' && this.item(state, turn.id, item)) updated = true
      }
    }
    // Process the oldest questions first so a bounded history keeps recent ones.
    for (const turn of [...turns].reverse()) {
      if (!Array.isArray(turn?.items) || !text(turn.id)) continue
      const interrupted = turn.status !== 'completed' && turn.status !== 'inProgress'
      if (interrupted) this.finish(state, turn.id, true)
      for (const item of turn.items) {
        if (!object(item) || item.type === 'userMessage') continue
        if (state.ended.get(turn.id) && item.type !== 'agentMessage') continue
        if (this.item(state, turn.id, item, true, turn.startedAt ? turn.startedAt * 1000 : undefined)) updated = true
      }
      if (turn.status === 'completed') this.finish(state, turn.id, false)
    }
    if (updated || before !== state.pending.size) this.changed(owner)
    else if (running !== !!state.turn) this.changed(owner, 'turn')
  }

  receive(owner: CodexSession, event: CodexEvent) {
    const { method, params, id } = event
    if (!this.current(owner) || params.threadId !== owner.threadId) return
    const state = this.state(owner)
    const before = state.pending.size
    const running = !!state.turn
    let updated = false
    const turn = object(params.turn) ? params.turn : undefined
    const turnId = turn?.id ?? params.turnId
    if (id !== undefined) {
      const standalone = method === 'mcpServer/elicitation/request' && turnId === null
      if (!standalone && (!text(turnId) || state.ended.has(turnId) || (state.turn && state.turn !== turnId))) return
      if (state.resolved.has(id)) return
      if (text(turnId)) state.turn = turnId
      for (const r of state.pending.values()) if (r.event?.id === id) return
      const ref = randomUUID()
      const itemId = text(params.itemId) ? params.itemId : undefined
      const form = rpcForm(event, itemId ? state.files.get(itemId) : undefined)
      state.pending.set(ref, { ref, at: Date.now(), turnId: text(turnId) ? turnId : null, itemId, event, form })
    } else if (method === 'serverRequest/resolved') {
      for (const r of state.pending.values()) {
        if (r.event?.id !== undefined && r.event.id === params.requestId) {
          state.resolved.add(r.event.id)
          state.pending.delete(r.ref)
        }
      }
    } else if (text(turnId) && !state.ended.has(turnId)) {
      if (method === 'turn/started' || method === 'turn/completed') {
        if (method === 'turn/started') {
          if (state.turn && state.turn !== turnId) this.finish(state, state.turn, true)
          state.turn = turnId
        }
        if (Array.isArray(turn?.items)) for (const item of turn.items)
          if (this.item(state, turnId, item)) updated = true
        if (method === 'turn/completed') this.finish(state, turnId, turn?.status !== 'completed')
      } else if (method === 'item/started' || method === 'item/completed' || method === 'item/fileChange/patchUpdated') {
        const item = method === 'item/fileChange/patchUpdated'
          ? { id: params.itemId, type: 'fileChange', changes: params.changes } : params.item
        if (!object(item) || (method === 'item/started' && item.type === 'agentMessage')) return
        if (!state.turn) state.turn = turnId
        updated = !!this.item(state, turnId, item)
      }
    }
    if (updated || before !== state.pending.size) this.changed(owner)
    else if (running !== !!state.turn) this.changed(owner, 'turn')
  }

  async respond(viewer: CodexSession, ref: string, answer: RequestAnswer) {
    const { owner, state, request } = this.find(viewer, ref)
    const { event, form, turnId, itemId } = request
    if (request.sending || form.kind === 'terminal' || (event && turnId && state.turn !== turnId)) return stale()
    const result = form.result?.(answer)
    const input = !event && itemId && form.questions ? asyncInput(itemId, form.questions, answer) : undefined
    if (!result && (!input || !this.canSend(owner))) throw new Error('작업자 터미널에서 입력 상태를 확인해 주세요.')
    // Reserve before the first await. A lost write cannot authorize a retry.
    request.sending = true
    this.changed(owner)
    try {
      if (event && result) {
        await this.runtime.respond(owner, event, result, () =>
          state.pending.get(ref) === request && !!this.visible(viewer, owner))
      } else {
        const active = state.turn
        await this.runtime.request(owner, active ? 'turn/steer' : 'turn/start', {
          clientUserMessageId: randomUUID(), input: [{ type: 'text', text: input, text_elements: [] }],
          ...(active ? { expectedTurnId: active } : {}),
        }, AbortSignal.timeout(3500))
      }
      if (itemId && !event) state.answered.set(itemId, 0)
      if (remember(state, request) && !state.pending.has(ref)) this.changed(owner)
    } catch (error) {
      // A steer can race turn completion. A rejected RPC is safe to retry by
      // hand, but a lost reply or a question resolved elsewhere is not.
      if (!event && error instanceof CodexAppError && error.diagnostic.reason === 'rpc' &&
          state.pending.get(ref) === request && this.threads.get(owner) === state) {
        request.sending = false
        this.changed(owner)
        throw new Error('답변이 전송되지 않았어요. 질문을 확인하고 다시 보내 주세요.')
      }
      throw new Error('응답 전달을 확인하지 못했어요. 원래 터미널을 확인해 주세요.')
    } finally {
      if (request.sending && state.pending.delete(ref)) {
        if (event?.id !== undefined) state.resolved.add(event.id)
        else if (itemId && state.answered.get(itemId) !== 0) state.retired.add(itemId)
        this.changed(owner)
      }
    }
  }
}
