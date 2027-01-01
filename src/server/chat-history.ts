import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { CodexApp, CodexAppError } from '../runtime/codex-app'
import type { CodexEvent } from '../runtime/codex-live'
import { runtimePaths } from '../runtime/paths'
import { internalPrompt, type QuickMessage } from '../shared/quick'
import { recent } from './quick-transcript'

type Item = { id: string; clientId?: string; type: string; content?: { type: string; text?: string }[]; text?: string; phase?: string }
type Turn = { id: string; status: string; items: Item[]; startedAt?: number; completedAt?: number | null }
const logs = new Map([
  ['commandExecution', '명령 실행'],
  ['fileChange', '파일 변경'],
  ['mcpToolCall', '도구 호출'],
  ['webSearch', '검색'],
])

// An asynchronous reply can steer a prompt or start a turn of its own.
// Keep only its presence so a standalone assistant answer stays visible.
function redactReply(item: Item): Item {
  if (item.type === 'userMessage' &&
      item.content?.some(c => c.type === 'text' && c.text?.trimStart().startsWith('<send_user_message_question_reply>')))
    return { id: item.id, type: 'questionReply' }
  return item
}

// Input is newest first. Replace item updates by ID within each turn only.
export function projectTurns(data: Turn[]) {
  const messages: QuickMessage[] = []
  const turns = new Map<string, Turn>()
  for (const turn of data) if (turn.id && !turns.has(turn.id)) turns.set(turn.id, turn)
  const latest = data[0]
  let complete: { turnId: string; version: string } | undefined
  for (const turn of [...turns.values()].reverse()) {
    const items = [...new Map(turn.items.map((item, i) => [item.id || '#' + i, redactReply(item)])).values()]
    const prompts = items
      .filter((i) => i.type === 'userMessage')
      .map((i) => ({
        id: i.id,
        text:
          i.content
            ?.filter((c) => c.type === 'text')
            .map((c) => c.text)
            .join('\n') ?? '',
      }))
    if (!prompts.length && !items.some(i => i.type === 'questionReply')) continue
    if (prompts.some((p) => !p.text.trim() || internalPrompt(p.text))) continue
    // A steer can follow a partial answer within the same turn.
    const group: QuickMessage[] = []
    const users = new Map(prompts.map(p => [p.id, p]))
    const counts = new Map<string, number>()
    for (const i of items) {
      const p = users.get(i.id)
      if (p) group.push({
        role: 'user',
        text: p.text.slice(0, 100000),
        turnId: turn.id,
        itemId: p.id,
      })
      const label = logs.get(i.type)
      if (label) counts.set(label, (counts.get(label) ?? 0) + 1)
      if (i.type !== 'agentMessage' || !i.text?.trim() || !['partial_answer', 'final_answer'].includes(i.phase ?? ''))
        continue
      group.push({
        role: 'assistant',
        text: i.text.slice(0, 100000),
        itemId: i.id,
        turnId: turn.id,
        final: i.phase === 'final_answer',
      })
    }
    const answer = group.at(-1)
    if (!answer) continue
    if (answer.final && turn.status === 'completed') {
      answer.confirmed = true
      if (turn === latest && prompts.length && group.every((m) => m.itemId)) {
        complete = { turnId: turn.id, version: createHash('sha256').update(JSON.stringify(group)).digest('hex') }
      }
    }
    if (counts.size)
      (group.find((m) => m.role === 'assistant') ?? answer).logs = Array.from(counts, ([k, v]) => k + ' ' + v + '건')
    // Timing is for placing local chat activity, never part of the answer version.
    for (const message of group) {
      const time = message.final ? turn.completedAt ?? turn.startedAt : turn.startedAt
      if (time && Number.isFinite(time)) message.at = time * 1000
    }
    messages.push(...group)
  }
  const visible = recent(messages)
  return {
    messages: visible,
    latest: latest?.id,
    status: latest?.status,
    startedAt: latest?.startedAt,
    // A separate app-server sees the live writer's unfinished turn as interrupted.
    unfinished: latest?.status === 'inProgress' || (latest?.status === 'interrupted' && latest.completedAt === null),
    direct: !!latest && messages.some(m => m.turnId === latest.id && m.role === 'user' && m.itemId),
    complete: visible.some((m) => m.turnId === latest?.id && m.role === 'user') ? complete : undefined,
  }
}

// Owned by the terminal server. A failed launch must not prevent the PTYs
// from starting. The next read reconnects without a background restart loop.
export class HistoryClient {
  private app?: CodexApp
  private disposed = false

  private connect() {
    if (this.disposed) throw new CodexAppError({ stage: 'launch', reason: 'cancelled' })
    if (!this.app || this.app.closed) this.app = new CodexApp(dirname(runtimePaths().socket))
    return this.app
  }

  list(params: object, signal: AbortSignal) {
    signal.throwIfAborted()
    return this.connect().request('thread/turns/list', params, signal)
  }

  dispose() {
    this.disposed = true
    this.app?.close()
  }
}

export async function readHistory(threadId: string, signal: AbortSignal, client: HistoryClient, latestOnly = false) {
  if (!/^[a-f0-9-]{36}$/i.test(threadId)) throw new CodexAppError({ stage: 'validate', reason: 'invalid-thread' })

  const turns = await readTurns(threadId, signal, client.list.bind(client), latestOnly)
  try {
    return projectTurns(turns)
  } catch {
    throw new CodexAppError({ stage: 'project', reason: 'invalid-turns', turns: turns.length })
  }
}

export async function readTurns(threadId: string, signal: AbortSignal,
  list: (params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>, latestOnly = false) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)])
  const turns: Turn[] = []
  let cursor: string | undefined
  const seen = new Set<string>()
  do {
    // Summary drops partial answers and the items counted in the activity log.
    const page = await list({
      threadId,
      limit: latestOnly ? 1 : 20,
      sortDirection: 'desc',
      itemsView: 'full',
      deferImages: true,
      cursor,
    }, deadline) as { data: Turn[]; nextCursor?: string }
    if (!Array.isArray(page?.data)) throw new CodexAppError({ stage: 'thread/turns/list', reason: 'invalid-page' })
    turns.push(...page.data)
    cursor = page.nextCursor
    if (latestOnly || !cursor || seen.has(cursor)) break
    seen.add(cursor)
  } while (turns.length < 120)
  return turns
}

// Retain only the data used for chat. Tool payloads, question forms and
// attachments must not be kept in the live cache.
function visibleItem(item: Item): Item {
  const { id, type } = item
  if (type === 'userMessage') {
    const text = item.content?.filter(c => c.type === 'text').map(c => c.text).join('\n') ?? ''
    return { id, type, clientId: item.clientId, content: [{ type: 'text', text: text.slice(0, 100000) }] }
  }
  if (type === 'agentMessage') return { id, type, phase: item.phase, text: item.text?.slice(0, 100000) }
  return { id, type }
}

// One instance per verified runtime binding. Pages are newest first, events
// arrive in wire order. Only an unseen turn can advance the head of the list.
export class LiveHistory {
  private turns: Turn[] = []
  private final = new WeakSet<Item>()

  constructor(private threadId: string, private onPrompt?: (clientId?: string) => void) {}

  snapshot() {
    const history = projectTurns(this.turns)
    const received = this.turns.flatMap(turn => turn.items.flatMap(item =>
      item.type === 'userMessage' && item.clientId ? [item.clientId] : []))
    return { ...history, received }
  }

  ended(id: string) {
    return this.turns.some(turn => turn.id === id && turn.status !== 'inProgress')
  }

  private merge(turn: Turn, items: Item[], source: 'page' | 'started' | 'completed') {
    const merged = new Map(turn.items.map(i => [i.id, i]))
    const ordered = new Map<string, Item>()
    for (const raw of items) {
      if (!raw?.id || !(logs.has(raw.type) || raw.type === 'userMessage' || raw.type === 'agentMessage')) continue
      const old = merged.get(raw.id)
      let item = visibleItem(redactReply(raw))
      if (!old && source !== 'page' && item.type === 'userMessage' &&
          !internalPrompt(item.content?.[0]?.text ?? '')) this.onPrompt?.(item.clientId)
      if (old && (this.final.has(old) || source === 'started' ||
          (source === 'page' && turn.status === 'inProgress' && old.text))) item = old
      if (source === 'completed' || (source === 'page' && turn.status !== 'inProgress')) this.final.add(item)
      merged.set(item.id, item)
      ordered.set(item.id, item)
    }
    // A page can supply an earlier user item missing from the stream.
    turn.items = [...(source === 'page' ? new Map([...ordered, ...merged]) : merged).values()]
  }

  // A lost start reply may be recovered between an older baseline and a
  // newer TUI turn. Insert it at the send boundary without moving either.
  fill(data: Turn[], before?: string) {
    for (const page of data) {
      if (!page?.id || !Array.isArray(page.items)) continue
      let turn = this.turns.find(t => t.id === page.id)
      if (!turn) {
        turn = { id: page.id, status: page.status, startedAt: page.startedAt, items: [] }
        const index = before === undefined ? -1 : this.turns.findIndex(t => t.id === before)
        if (index < 0) this.turns.push(turn)
        else this.turns.splice(index, 0, turn)
      } else if (turn.status === 'inProgress' && page.status !== 'inProgress') {
        turn.status = page.status
      }
      turn.startedAt ??= page.startedAt
      turn.completedAt ??= page.completedAt
      this.merge(turn, page.items, 'page')
    }
    this.turns.length = Math.min(this.turns.length, 120)
  }

  receive({ id, method, params }: CodexEvent) {
    if (id !== undefined || params.threadId !== this.threadId) return false
    const lifecycle = method === 'turn/started' || method === 'turn/completed'
    const delta = method === 'item/agentMessage/delta'
    if (!lifecycle && !delta && method !== 'item/started' && method !== 'item/completed') return false
    const update = lifecycle ? params.turn as Turn : undefined
    const turnId = lifecycle ? update?.id : params.turnId
    if (typeof turnId !== 'string' || !turnId) return false
    let turn = this.turns.find(t => t.id === turnId)
    if (!turn) {
      turn = { id: turnId, status: 'inProgress', items: [] }
      this.turns.unshift(turn)
      if (this.turns.length > 120) this.turns.pop()
    }
    if (update) {
      if (turn.status === 'inProgress') {
        turn.status = update.status
        turn.startedAt = update.startedAt ?? turn.startedAt
        turn.completedAt = update.completedAt
      }
      this.merge(turn, update.items ?? [], method === 'turn/completed' ? 'completed' : 'started')
    } else if (delta) {
      if (turn.status !== 'inProgress' || typeof params.itemId !== 'string' || typeof params.delta !== 'string') return false
      let item = turn.items.find(i => i.id === params.itemId)
      if (!item) {
        item = { type: 'agentMessage', id: params.itemId }
        turn.items.push(item)
      }
      if (this.final.has(item) || item.type !== 'agentMessage') return false
      item.text = ((item.text ?? '') + params.delta).slice(0, 100000)
    } else {
      this.merge(turn, [params.item as Item], method === 'item/completed' ? 'completed' : 'started')
    }
    return true
  }
}
