import { readFileSync } from 'node:fs'
import { writeJson } from '../runtime/json-file'
import { maxReportBytes, type InboxPage, type Report } from '../shared/inbox'

function positive(value: number) {
  return Number.isSafeInteger(value) && value > 0
}

function validate({ text, key }: Pick<Report, 'text' | 'key'>) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > maxReportBytes) {
    throw new Error('Expected a nonempty report of at most 8 KiB')
  }
  if (key !== undefined && (typeof key !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(key))) {
    throw new Error('Invalid report key')
  }
}

// Only the terminal server writes the journal. A successful atomic replacement
// always precedes publication, including when several workers finish together.
export class InboxStore {
  private cursor = 0
  private messages: Report[] = []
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

  private save(messages: Report[], cursor = this.cursor) {
    writeJson(this.file, { cursor, messages })
    this.messages = messages
    this.cursor = cursor
  }

  pendingTasks() {
    return new Set(this.messages.filter(m => !m.ackedAt).map(m => m.toTaskId))
  }

  send(input: Omit<Report, 'id' | 'at' | 'ackedAt'>) {
    if (this.error) throw this.error
    validate(input)
    if (input.key !== undefined) {
      const previous = this.messages.find(m => m.fromTaskId === input.fromTaskId &&
        m.toTaskId === input.toTaskId && m.key === input.key)
      if (previous) {
        if (previous.text !== input.text) throw new Error('Report key already used for different content')
        return { message: previous, created: false }
      }
    }
    const message = { ...input, id: this.cursor + 1, at: Date.now() }
    this.save([...this.messages, message], message.id)
    return { message, created: true }
  }

  read(taskId: string, unread = false, after = 0): InboxPage {
    if (this.error) throw this.error
    if (typeof unread !== 'boolean' || !Number.isSafeInteger(after) || after < 0) throw new Error('Invalid inbox filter')
    const messages: Report[] = []
    for (const m of this.messages) {
      if (m.toTaskId !== taskId || m.id <= after || (unread && m.ackedAt)) continue
      if (messages.length === 50) return { messages, more: true }
      messages.push(m)
    }
    return { messages, more: false }
  }

  ack(taskId: string, ids: number[]) {
    if (this.error) throw this.error
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 || !ids.every(positive)) throw new Error('Invalid report IDs')
    const requested = new Set(ids)
    const at = Date.now()
    let found = 0
    let changed = false
    const next = this.messages.map(m => {
      if (m.toTaskId !== taskId || !requested.has(m.id)) return m
      found++
      if (m.ackedAt) return m
      changed = true
      return { ...m, ackedAt: at }
    })
    if (found !== requested.size) throw new Error('Unknown report in this inbox')
    if (changed) this.save(next)
    return { acked: [...requested] }
  }

  remove(taskId: string) {
    if (this.error) throw this.error
    const kept = this.messages.filter(m => m.fromTaskId !== taskId && m.toTaskId !== taskId)
    if (kept.length !== this.messages.length) this.save(kept)
  }
}
