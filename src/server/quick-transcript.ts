import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, sep } from 'node:path'
import type { AgentIdentity } from '../shared/types'
import { internalPrompt, type QuickMessage } from '../shared/quick'
import { conversationKey } from '../runtime/conversation-store'

export function recent(messages: QuickMessage[]) {
  let remaining = 320_000
  let i = messages.length
  while (i && messages.length - i < 120 && (remaining -= messages[i - 1].text.length) >= 0) i--
  return messages.slice(i)
}

function blocks(content: unknown, type: string) {
  if (!Array.isArray(content)) return ''
  return content.filter(b => b?.type === type && typeof b.text === 'string').map(b => b.text).join('\n')
}

// A provider transcript also contains instructions, tools, reasoning, and
// intermediate messages. Only project explicit user and final text events.
export function parseTranscript(provider: AgentIdentity['provider'], data: string) {
  const messages: QuickMessage[] = []
  let answer = ''
  let userInTurn = false
  let hidden = false
  function finish() {
    if (!hidden && answer.trim()) messages.push({ role: 'assistant', text: answer.slice(0, 100_000) })
    answer = ''
  }
  function user(text: unknown) {
    if (typeof text !== 'string' || !text.trim()) return
    finish()
    hidden = internalPrompt(text) || /^<(?:local-command-|command-name>|system-reminder>)/i.test(text.trimStart())
    if (!hidden) messages.push({ role: 'user', text: text.slice(0, 100_000) })
  }
  for (const line of data.split('\n')) {
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (provider === 'codex') {
      if (row?.type !== 'event_msg') continue
      const p = row.payload
      if (p?.type === 'task_started' || p?.type === 'task_complete') userInTurn = false
      const item = p?.type === 'item_completed' ? p.item : undefined
      if (p?.type === 'user_message' || item?.type === 'UserMessage') {
        const text = item ? blocks(item.content, 'text') : p.message
        if (!userInTurn || answer || messages.at(-1)?.text !== text) user(text)
        userInTurn = true
      }
      if (item?.type === 'AgentMessage' && item.phase === 'final_answer') answer = blocks(item.content, 'Text')
      if (p?.type === 'agent_message' && p.phase === 'final_answer' && typeof p.message === 'string') answer = p.message
      if (p?.type === 'task_complete' && typeof p.last_agent_message === 'string') answer = p.last_agent_message
    } else {
      if (row?.isMeta || row?.isSidechain || row?.message?.role !== row?.type) continue
      const content = row?.message?.content
      const text = typeof content === 'string' ? content : blocks(content, 'text')
      if (row?.type === 'user') user(text)
      if (row?.type === 'assistant') {
        answer = row.message.stop_reason === 'tool_use' || (Array.isArray(content) && content.some(b => b?.type === 'tool_use')) ? '' : text
      }
    }
  }
  finish()
  return recent(messages)
}

export async function readTranscript(agent: AgentIdentity, file: string) {
  conversationKey(agent)
  const { provider, conversationId } = agent
  if (typeof file !== 'string' || !isAbsolute(file)) return []
  const base = provider === 'codex' ? join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions')
    : join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
  const [root, path] = await Promise.all([realpath(base), realpath(file)])
  const name = basename(path)
  if (!path.startsWith(root + sep) || !(name === conversationId + '.jsonl' ||
    (provider === 'codex' && name.startsWith('rollout-') && name.endsWith('-' + conversationId + '.jsonl')))) return []
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) return []
    const size = Math.min(stat.size, 4 * 1024 * 1024)
    const buf = Buffer.alloc(size)
    const { bytesRead } = await handle.read(buf, 0, size, stat.size - size)
    return parseTranscript(provider, buf.toString('utf8', 0, bytesRead))
  } finally { await handle.close() }
}
