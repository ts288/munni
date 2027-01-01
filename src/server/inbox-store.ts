import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { writeJson } from '../runtime/json-file'
import { maxReportBytes } from '../shared/inbox'

type Content = {
  fromTaskId: string
  fromSessionId: string
  toTaskId: string
  text: string
  key: string
  mainThreadId: string
}

// Old journal entries may lack a key or an authenticated destination. Retain
// them as history, never replay them to whoever happens to have that Task.
type Entry = Omit<Content, 'key' | 'mainThreadId'> & {
  id: number
  at: number
  key?: string
  mainThreadId?: string
  ackedAt?: number
  attempt?: string
  afterTurn?: string
  deliveredAt?: number
}

function positive(value: number) {
  return Number.isSafeInteger(value) && value > 0
}

function validate({ text, key }: Pick<Entry, 'text' | 'key'>) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > maxReportBytes)
    throw new Error('Expected a nonempty report of at most 8 KiB')
  if (key !== undefined && (typeof key !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(key)))
    throw new Error('Invalid report key')
}

// Only the terminal server writes the journal. Commit before exposing a new
// receipt or sending a turn. Delivery is not evidence of Task completion.
export class InboxStore {
  private cursor = 0
  private messages: Entry[] = []
  private error?: Error

  constructor(private readonly file: string) {
    try {
      const { cursor, messages } = JSON.parse(readFileSync(file, 'utf8'))
      if (!Number.isSafeInteger(cursor) || cursor < 0 || !Array.isArray(messages)) throw new Error('Invalid inbox')
      let previous = 0
      for (const m of messages) {
        validate(m)
        if (!positive(m.id) || m.id <= previous || m.id > cursor || !positive(m.at) ||
            (m.ackedAt !== undefined && !positive(m.ackedAt)) ||
            (m.deliveredAt !== undefined && !positive(m.deliveredAt)) ||
            (m.afterTurn !== undefined && typeof m.afterTurn !== 'string') ||
            (m.attempt !== undefined && (typeof m.attempt !== 'string' || !/^[a-f0-9-]{36}$/.test(m.attempt))) ||
            (m.mainThreadId !== undefined && (typeof m.mainThreadId !== 'string' || !m.mainThreadId)) ||
            ![m.fromTaskId, m.fromSessionId, m.toTaskId].every(x => typeof x === 'string' && x)) {
          throw new Error('Invalid report')
        }
        previous = m.id
      }
      this.cursor = cursor
      this.messages = messages
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.error = new Error('Cannot load inbox: ' + (error as Error).message)
      }
    }
  }

  private save(messages: Entry[], cursor = this.cursor) {
    if (this.error) throw this.error
    writeJson(this.file, { cursor, messages })
    this.messages = messages
    this.cursor = cursor
  }

  latestReports(taskId: string, ownerRef: string) {
    const latest = new Map<string, { text: string; at: number }>()
    for (const m of this.messages) {
      if (m.toTaskId === taskId && m.mainThreadId &&
          createHash('sha256').update('codex/' + m.mainThreadId).digest('hex') === ownerRef)
        latest.set(m.fromTaskId, { text: m.text, at: m.at })
    }
    return latest
  }

  pendingTasks() {
    return new Set(this.messages.filter(m => m.mainThreadId && !m.deliveredAt && !m.ackedAt).map(m => m.toTaskId))
  }

  append(input: Content) {
    if (this.error) throw this.error
    validate(input)
    if (!input.key || !input.mainThreadId) throw new Error('Missing report key or owner')
    const previous = this.messages.find(m => m.fromTaskId === input.fromTaskId &&
      m.toTaskId === input.toTaskId && m.key === input.key)
    if (previous) {
      if (previous.text !== input.text || previous.mainThreadId !== input.mainThreadId)
        throw new Error('Report key already used for different content or owner')
      return { id: previous.id, created: false }
    }
    const message = { ...input, id: this.cursor + 1, at: Date.now() }
    this.save([...this.messages, message], message.id)
    return { id: message.id, created: true }
  }

  batch(taskId: string, threadId: string) {
    if (this.error) throw this.error
    const pending = this.messages.filter(m => m.toTaskId === taskId && m.mainThreadId === threadId &&
      !m.deliveredAt && !m.ackedAt)
    const attempt = pending[0]?.attempt
    return pending.filter(m => m.attempt === attempt).slice(0, 8)
  }

  mark(ids: number[], attempt: string, delivered = false, afterTurn?: string) {
    this.save(this.messages.map(m => ids.includes(m.id)
      ? { ...m, attempt, afterTurn: delivered ? undefined : afterTurn, deliveredAt: delivered ? Date.now() : undefined } : m))
  }

  remove(taskId: string) {
    const kept = this.messages.filter(m => m.fromTaskId !== taskId && m.toTaskId !== taskId)
    if (kept.length !== this.messages.length) this.save(kept)
  }
}
