import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentIdentity } from '../shared/types'
import { writeJson } from './json-file'

type SavedLink = AgentIdentity & { taskId: string; workspaceId: string | null }

export function conversationKey({ provider, conversationId }: AgentIdentity) {
  if ((provider !== 'codex' && provider !== 'claude') || typeof conversationId !== 'string' ||
      !/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,159}$/.test(conversationId)) throw new Error('Invalid agent identity')
  return provider + '/' + conversationId
}

// Only the server writes this index. The workspace is provenance, never the
// target for a resume. Task data and conversation transcripts stay in place.
export class ConversationStore {
  private readonly file: string
  private readonly deliveryFile: string
  private deliveries?: Map<string, string>
  private entries = new Map<string, SavedLink>()
  private loadError?: Error

  // Runtime associations are process-local. Never write a socket, PTY or
  // launch credential to the durable conversation index.
  private readonly groups = new Map<string, string>()

  codexGroup(id: string) { return this.groups.get(id) }

  rememberGroup(id: string, group: string) {
    this.groups.set(id, group)
  }

  constructor(directory: string) {
    this.file = join(directory, 'conversation-links.json')
    this.deliveryFile = join(directory, 'codex-instructions.json')
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8'))
      if (data?.version !== 1 || !Array.isArray(data.links)) throw new Error('Invalid conversation index')
      for (const item of data.links) {
        const id = conversationKey(item)
        const { provider, conversationId, taskId, workspaceId } = item
        if (this.entries.has(id) || typeof taskId !== 'string' || !taskId ||
            (workspaceId !== null && typeof workspaceId !== 'string')) throw new Error('Invalid conversation link')
        this.entries.set(id, { provider, conversationId, taskId, workspaceId })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      this.entries.clear()
      this.loadError = new Error(`Cannot load conversation links from ${this.file}: ${(error as Error).message}`)
      console.error(this.loadError.message)
    }
  }

  // Bound the receipt cache and retain only opaque hashes, even for unlinked
  // sessions. A cache failure can repeat instructions but cannot break a bind.
  needsSkills(agent: AgentIdentity, hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) return false
    const key = createHash('sha256').update(conversationKey(agent)).digest('hex')
    if (!this.deliveries) {
      this.deliveries = new Map()
      try {
        const entries = JSON.parse(readFileSync(this.deliveryFile, 'utf8'))
        for (const [id, version] of Object.entries(entries).slice(-2048)) {
          if (/^[a-f0-9]{64}$/.test(id) && typeof version === 'string' && /^[a-f0-9]{64}$/.test(version))
            this.deliveries.set(id, version)
        }
      } catch { /* first use or unavailable cache */ }
    }
    return this.deliveries.get(key) !== hash
  }

  includeSkills(agent: AgentIdentity, hash: string, reset: boolean) {
    if (!/^[a-f0-9]{64}$/.test(hash)) return false
    if (!this.needsSkills(agent, hash)) return reset
    const key = createHash('sha256').update(conversationKey(agent)).digest('hex')
    const deliveries = this.deliveries!
    deliveries.set(key, hash)
    if (deliveries.size > 2048) deliveries.delete(deliveries.keys().next().value!)
    try { writeJson(this.deliveryFile, Object.fromEntries(deliveries)) } catch { /* memory only */ }
    return true
  }

  get(id: string) {
    if (this.loadError) throw this.loadError
    return this.entries.get(id)
  }

  forTask(taskId: string) {
    if (this.loadError) throw this.loadError
    return [...this.entries.values()].filter(item => item.taskId === taskId)
  }

  // Expose eligibility to the Tree without disclosing conversation identifiers.
  resumableTasks() {
    if (this.loadError) return []
    const unique = new Map<string, boolean>()
    for (const { taskId } of this.entries.values()) unique.set(taskId, !unique.has(taskId))
    return [...unique].filter(([, single]) => single).map(([id]) => id)
  }

  set(agent: AgentIdentity, taskId: string | undefined, workspaceId: string | null) {
    const id = conversationKey(agent)
    if (this.get(id)?.taskId === taskId) return
    const next = new Map(this.entries)
    if (taskId) next.set(id, { provider: agent.provider, conversationId: agent.conversationId, taskId, workspaceId })
    else next.delete(id)
    this.commit(next)
  }

  removeTask(taskId: string) {
    const next = new Map([...this.entries].filter(([, item]) => item.taskId !== taskId))
    if (next.size !== this.entries.size) this.commit(next)
  }

  private commit(next: Map<string, SavedLink>) {
    writeJson(this.file, { version: 1, links: [...next.values()] })
    this.entries = next
  }
}
