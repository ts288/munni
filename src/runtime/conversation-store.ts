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
  private entries = new Map<string, SavedLink>()
  private loadError?: Error

  constructor(directory: string) {
    this.file = join(directory, 'conversation-links.json')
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
