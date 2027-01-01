import type { AgentRequestCard, ChatActivity, QuickMessage, QuickSnapshot } from './quick'

type RequestRow = { kind: 'question' | 'approval'; key: string; card: AgentRequestCard }
type Row = { kind: 'message'; message: QuickMessage } | RequestRow | ChatActivity

// Use a single scrollable timeline without adding worker events to the
// provider transcript, completion receipt or next-prompt predictions.
export function chatRows({ messages, activity, requests }: Pick<QuickSnapshot, 'messages' | 'activity' | 'requests'>) {
  const slots = new Map<number, (ChatActivity | RequestRow)[]>()
  const replaced = new Set<number>()
  const entries: (ChatActivity | RequestRow)[] = [...activity ?? []]
  for (const card of requests ?? []) {
    entries.push({ kind: card.questions?.length ? 'question' : 'approval', key: card.ref, card })
  }
  const time = (row: ChatActivity | RequestRow) => 'card' in row ? row.card.at ?? Infinity : row.at
  for (const row of entries.sort((a, b) => time(a) - time(b))) {
    const question = row.kind === 'question' ? row.card : row.kind === 'answered' ? row : undefined
    let index = question?.messageIndex
    if (index !== undefined && question?.own && messages[index]?.role === 'assistant') {
      // Codex also renders its own async form as an agentMessage. Use its
      // position instead of displaying the same question twice.
      replaced.add(index)
    } else {
      const at = time(row)
      index = messages.findIndex(m => m.at !== undefined && m.at > at)
      if (index < 0) index = messages.length
    }
    const slot = slots.get(index) ?? []
    slot.push(row)
    slots.set(index, slot)
  }
  const rows: Row[] = []
  for (let i = 0; i <= messages.length; i++) {
    const slot = slots.get(i)
    if (slot) rows.push(...slot)
    if (i < messages.length && !replaced.has(i)) rows.push({ kind: 'message', message: messages[i] })
  }
  return { rows }
}
