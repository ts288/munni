import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { CodexApp, CodexAppError } from '../runtime/codex-app'
import { runtimePaths } from '../runtime/paths'
import { internalPrompt, type QuickMessage } from '../shared/quick'
import { recent } from './quick-transcript'

type Item = { id: string; type: string; content?: { type: string; text?: string }[]; text?: string; phase?: string }
type Turn = { id: string; status: string; items: Item[]; startedAt?: number; completedAt?: number | null }
const logs = new Map([
  ['commandExecution', '명령 실행'],
  ['fileChange', '파일 변경'],
  ['mcpToolCall', '도구 호출'],
  ['webSearch', '검색'],
])

// Input is newest first. Replace item updates by ID within each turn only.
export function projectTurns(data: Turn[]) {
  const messages: QuickMessage[] = []
  const turns = new Map<string, Turn>()
  for (const turn of data) if (turn.id && !turns.has(turn.id)) turns.set(turn.id, turn)
  const latest = data[0]
  let complete: { turnId: string; version: string } | undefined
  for (const turn of [...turns.values()].reverse()) {
    const items = [...new Map(turn.items.map((item, i) => [item.id || '#' + i, item])).values()]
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
    if (!prompts.length || prompts.some((p) => !p.text.trim() || internalPrompt(p.text))) continue
    const group: QuickMessage[] = prompts.map((p) => ({
      role: 'user',
      text: p.text.slice(0, 100000),
      turnId: turn.id,
      itemId: p.id,
    }))
    const counts = new Map<string, number>()
    for (const i of items) {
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
    const answer = group.at(-1)!
    if (answer.final && turn.status === 'completed') {
      answer.confirmed = true
      if (turn === latest && group.every((m) => m.itemId)) {
        complete = { turnId: turn.id, version: createHash('sha256').update(JSON.stringify(group)).digest('hex') }
      }
    }
    if (counts.size)
      (group.find((m) => m.role === 'assistant') ?? answer).logs = Array.from(counts, ([k, v]) => k + ' ' + v + '건')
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

  async start() {
    await this.connect().ready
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

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)])
  const turns: Turn[] = []
  let cursor: string | undefined
  const seen = new Set<string>()
  do {
    // Summary drops partial answers and the items counted in the activity log.
    const page = await client.list({
      threadId,
      limit: latestOnly ? 1 : 20,
      sortDirection: 'desc',
      itemsView: 'full',
      deferImages: true,
      cursor,
    }, deadline)
    if (!Array.isArray(page?.data)) throw new CodexAppError({ stage: 'thread/turns/list', reason: 'invalid-page' })
    turns.push(...page.data)
    cursor = page.nextCursor
    if (latestOnly || !cursor || seen.has(cursor)) break
    seen.add(cursor)
  } while (turns.length < 120)
  try {
    return projectTurns(turns)
  } catch {
    throw new CodexAppError({ stage: 'project', reason: 'invalid-turns', turns: turns.length })
  }
}
