import { createHash, randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { AgentIdentity, AgentResume, AgentStart, PairRequest, PaneLink } from '../shared/types'
import { ConversationStore, conversationKey } from '../runtime/conversation-store'
import type { CodexRuntime, CodexSession } from './codex-runtime'
import type { Layout } from './layout'
import type { RestoreTarget, SavedAgent } from '../runtime/layout-store'
import type { SessionManager } from './session-manager'
import type { TaskStore } from './task-store'

export type SessionSource = Pick<PaneLink, 'sessionId' | 'paneId' | 'agent'> & {
  taskId: string | null
  groupId?: string
}

type LiveAgent = SavedAgent & { sessionId: string }

// A live caller is tied to a running PTY. Its saved Task belongs to the
// conversation and survives the loss of both the PTY and the workspace.
export class AgentLinks {
  private readonly leases = new WeakMap<LiveAgent, CodexSession>()
  private readonly bound = new Map<string, LiveAgent>()
  // The agent can exit to the shell between two /resume calls. Retain only
  // ownership of the displayed Task, never the ability to act as that caller.
  private readonly owners = new Map<string, { id: string; taskId: string }>()
  private readonly pending = new Map<string, { agent: AgentIdentity; request: PairRequest }>()

  constructor(private sessions: SessionManager, private layout: Layout, private tasks: TaskStore,
    private store: ConversationStore, private changed: () => void, private codex?: CodexRuntime) {}

  private owns(agent: AgentIdentity, sessionId: string) {
    if (!this.sessions.managedCodex(sessionId)) return true
    const member = this.codex?.session(sessionId)
    return !!member && !this.sessions.codexSuspended(sessionId) && agent.provider === 'codex' &&
      member.threadId === agent.conversationId && this.codex?.owner(agent.conversationId) === member
  }

  // Only the lease that opened this exact thread can establish a managed
  // binding. Neither a hook nor a manually supplied ID may switch it.
  fromRuntime(member: CodexSession, agent: AgentStart) {
    if (!this.codex || this.codex.session(agent.sessionId) !== member || !this.owns(agent, agent.sessionId) ||
        !this.sessions.managedCodex(agent.sessionId)) throw new Error('Codex launch no longer owns this terminal.')
    const result = this.connect(agent)
    if (result?.status === 'conflict') throw new Error('Resume this conversation in a free terminal.')
    if (this.lookup(agent)?.sessionId !== member.sessionId) throw new Error('Codex terminal could not be verified.')
    this.store.rememberGroup(agent.conversationId, member.groupId)
    return result
  }

  prune() {
    let unbound = false
    for (const [id, link] of this.bound) {
      const member = this.leases.get(link)
      if ((member && this.codex?.session(link.sessionId) !== member) ||
          this.sessions.foreground(link.sessionId) !== link.provider || !this.owns(link, link.sessionId)) {
        this.bound.delete(id)
        unbound = true
      }
    }
    for (const [id, pair] of this.pending) {
      if (pair.request.expiresAt <= Date.now()) this.pending.delete(id)
    }
    if (this.owners.size) {
      const live = new Set(this.sessions.list().filter(s => s.processStatus === 'running').map(s => s.id))
      for (const sessionId of this.owners.keys()) if (!live.has(sessionId)) this.owners.delete(sessionId)
    }
    if (unbound) this.changed()
  }

  lookup(agent: AgentIdentity) {
    this.prune()
    const link = this.bound.get(conversationKey(agent))
    return link ? this.layout.current(link.sessionId) : null
  }

  requests() {
    this.prune()
    return [...this.pending.values()].map(item => item.request)
  }

  request(agent: AgentIdentity & { cwd: string }) {
    const id = conversationKey(agent)
    if (this.lookup(agent)) throw new Error('Already paired. Check munni pane current --json.')
    const previous = this.pending.get(id)
    if (previous) return previous.request
    if (this.pending.size >= 32) throw new Error('Too many pending terminal links')
    if (typeof agent.cwd !== 'string' || !agent.cwd.startsWith('/')) throw new Error('Invalid caller directory')
    const request = {
      provider: agent.provider, code: randomBytes(5).toString('hex'), cwd: agent.cwd, expiresAt: Date.now() + 120000,
    }
    this.pending.set(id, { agent, request })
    this.changed()
    return request
  }

  accept({ sessionId, paneId, tabId }: PaneLink, code: string) {
    this.prune()
    const entry = [...this.pending.values()].find(item => item.request.code === code)
    if (!entry) throw new Error('Pairing request expired. Request a new code.')
    if (this.layout.current(sessionId).tabId !== tabId) throw new Error('Terminal moved. Select it again.')
    const result = this.fromHook({ ...entry.agent, sessionId, paneId, source: 'resume' })
    if (result?.status === 'conflict') throw new Error('This terminal has another Task. Resume in a free terminal.')
  }

  private current(sessionId: string) {
    return [...this.bound.values()].find(item => item.sessionId === sessionId)
  }

  workerLink(member: CodexSession) {
    if (!member.threadId) return
    const link = this.store.get('codex/' + member.threadId)
    if (link?.mainConversationId && this.sessions.info(member.sessionId).taskId === link.taskId)
      return { taskId: link.taskId, mainConversationId: link.mainConversationId }
  }

  reference(sessionId: string, provider: AgentIdentity['provider'] | undefined) {
    const agent = this.current(sessionId)
    if (agent && agent.provider === provider) return createHash('sha256').update(conversationKey(agent)).digest('hex')
  }

  directory(sessionId: string, provider: AgentIdentity['provider']) {
    const agent = this.current(sessionId)
    return agent?.provider === provider ? agent.cwd : undefined
  }

  restoring(sessionId: string) {
    const target = this.sessions.restoring(sessionId)
    if (target && this.tasks.has(target.taskId) &&
        this.store.get(conversationKey(target.agent))?.taskId === target.taskId) return target
  }

  restoreVerified(sessionId: string, target: RestoreTarget) {
    if (this.restoring(sessionId) !== target || this.current(sessionId)) return
    const { paneId, tabId, taskId } = this.layout.current(sessionId)
    if (!tabId || (taskId && taskId !== target.taskId) || this.lookup(target.agent)) return
    this.verify(target.agent, sessionId, paneId)
    this.layout.assignTask(sessionId, target.taskId)
    this.remember(target.agent, sessionId, target.taskId)
  }

  // A sibling may finish restoring first and trigger a layout write. Keep
  // the original launch target on disk without presenting it as a live pair.
  capture(sessionId: string, taskId?: string) {
    const pending = this.restoring(sessionId)
    if (pending && (!taskId || taskId === pending.taskId)) return pending
    const agent = this.current(sessionId)
    if (!taskId && this.sessions.info(sessionId).quick) {
      const identity = agent && this.sessions.foreground(sessionId) === agent.provider ? agent : this.sessions.quickResume(sessionId)
      if (identity && !this.store.get(conversationKey(identity))) {
        const { provider, conversationId, cwd, transcriptPath } = identity
        return { agent: { provider, conversationId, cwd, transcriptPath } }
      }
    }
    if (!taskId || !agent || this.sessions.foreground(sessionId) !== agent.provider ||
        this.store.get(conversationKey(agent))?.taskId !== taskId) return
    const { provider, conversationId, cwd, transcriptPath } = agent
    return { taskId, agent: { provider, conversationId, cwd, transcriptPath } }
  }

  private verify(agent: AgentIdentity, sessionId: string, paneId: string) {
    this.prune()
    const existing = this.bound.get(conversationKey(agent))
    if (existing && existing.sessionId !== sessionId && this.layout.current(existing.sessionId).tabId) {
      throw new Error('This conversation is already paired with a different live terminal.')
    }
    if (!this.owns(agent, sessionId) || this.sessions.foreground(sessionId) !== agent.provider || this.sessions.info(sessionId).paneId !== paneId) {
      throw new Error('Select the terminal running the matching agent.')
    }
  }

  private bind(agent: SavedAgent, sessionId: string) {
    this.sessions.finishRestore(sessionId)
    const previous = this.current(sessionId)
    if (previous) this.bound.delete(conversationKey(previous))
    const id = conversationKey(agent)
    const cwd = typeof agent.cwd === 'string' && isAbsolute(agent.cwd) ? agent.cwd : undefined
    const transcriptPath = agent.provider === 'claude' && this.sessions.info(sessionId).quick && typeof agent.transcriptPath === 'string' &&
      isAbsolute(agent.transcriptPath) ? agent.transcriptPath : undefined
    // Keep the lease out of enumerable identity fields returned to callers.
    const live: LiveAgent = { sessionId, provider: agent.provider, conversationId: agent.conversationId, cwd, transcriptPath }
    const member = this.codex?.session(sessionId)
    if (member) this.leases.set(live, member)
    this.bound.set(id, live)
    this.pending.delete(id)
    this.changed()
  }

  // Resolve the caller before a mutation. A hook or a confirmed pairing
  // also covers GUI actions and CLIs without a conversation environment.
  caller(sessionId: string, link?: Pick<PaneLink, 'paneId' | 'agent'>, target?: string | null) {
    this.prune()
    const current = this.current(sessionId)
    if (!current && this.sessions.managedCodex(sessionId)) {
      if (link) throw new Error('The active Codex conversation has not been verified.')
      return
    }
    if (link?.agent) {
      this.verify(link.agent, sessionId, link.paneId)
      if (current && conversationKey(current) !== conversationKey(link.agent)) {
        throw new Error('The active conversation changed. Check the caller before linking.')
      }
    }
    const agent = link?.agent ?? current
    if (agent && target !== undefined) this.checkTarget(agent, target)
    return agent
  }

  // For CLI requests only. The transport must independently verify the
  // managed group marker. GUI attachment/input does not impersonate a CLI.
  checkControl(source: SessionSource, targetId: string,
    matchesGroup: (threadId: string, marker?: string) => boolean,
    owns: (main: CodexSession, worker: CodexSession) => boolean, writing: boolean) {
    const { sessionId, paneId, agent, taskId } = source
    const from = this.sessions.info(sessionId)
    if (from.processStatus !== 'running' || from.paneId !== paneId || (from.taskId ?? null) !== taskId)
      throw new Error('The calling terminal or Task changed.')
    const caller = this.caller(sessionId, source, taskId)
    const member = this.codex?.session(sessionId)
    if (!caller && !source.groupId && !this.sessions.foreground(sessionId) && !member) return // ordinary shell
    if (!caller || (source.groupId && !member) || (member && (!agent || !source.groupId ||
        !this.sessions.managedCodex(sessionId) || !this.owns(caller, sessionId) ||
        !matchesGroup(caller.conversationId, source.groupId))))
      throw new Error('Verify the calling conversation before controlling a terminal.')
    if (sessionId === targetId) return
    const target = this.sessions.info(targetId)
    if (!taskId || !target.taskId || target.processStatus !== 'running')
      throw new Error('Select a live terminal assigned to this plan.')
    if (this.tasks.get(taskId).parentTaskId === target.taskId)
      throw new Error('Use munni plan report to report to a parent Task.')
    if (this.tasks.get(target.taskId).parentTaskId !== taskId)
      throw new Error('An agent can only control its own assigned workers.')
    const other = this.codex?.session(targetId)
    if (!writing && !member && !other && !this.sessions.managedCodex(targetId)) return
    if (!member || !other || !owns(member, other)) throw new Error('The worker conversation or execution group changed.')
    return other
  }

  checkTarget(agent: AgentIdentity, target: string | null) {
    const saved = this.store.get(conversationKey(agent))
    if (saved && saved.taskId !== target && this.tasks.has(saved.taskId)) {
      throw new Error('Conversation is already linked to Task ' + saved.taskId + '. Resume it in a free terminal or detach it first.')
    }
  }

  remember(agent: AgentIdentity | undefined, sessionId: string, taskId: string | undefined) {
    const owner = this.owners.get(sessionId)
    this.owners.delete(sessionId)
    if (!agent) {
      if (!taskId && owner) {
        const saved = this.store.get(owner.id)
        if (saved?.taskId === owner.taskId) this.store.set(saved, undefined, null)
      }
      return
    }
    const { tabId } = this.layout.current(sessionId)
    this.store.set(agent, taskId, tabId)
    // Detaching removed the saved group. Restore it only for the current
    // launcher lease, including when the same main is attached again.
    const member = taskId && agent.provider === 'codex' && this.codex?.session(sessionId)
    if (member && this.owns(agent, sessionId)) this.store.rememberGroup(agent.conversationId, member.groupId)
    if (taskId) this.owners.set(sessionId, { id: conversationKey(agent), taskId })
    if (!this.current(sessionId)) this.bind(agent, sessionId)
    else this.changed()
  }

  fromHook(agent: AgentStart): AgentResume | undefined {
    if (this.sessions.managedCodex(agent.sessionId) ||
        (agent.provider === 'codex' && this.codex?.owner(agent.conversationId)))
      throw new Error('Managed Codex conversations use the verified launch connection.')
    return this.connect(agent)
  }

  private connect(agent: AgentStart): AgentResume | undefined {
    const { sessionId, paneId } = agent
    this.verify(agent, sessionId, paneId)
    const target = this.restoring(sessionId)
    const source = agent.source === 'startup' && target && conversationKey(target.agent) === conversationKey(agent)
      ? 'resume' : agent.source
    const pane = this.layout.current(sessionId)
    if (!pane.tabId) throw new Error('Cannot resume in a closed pane')
    const id = conversationKey(agent)
    const previous = this.current(sessionId)
    const saved = source === 'resume' ? this.store.get(id) : undefined
    if (agent.provider === 'codex' && source !== 'clear' && previous && conversationKey(previous) === id &&
        (!saved || saved.taskId === pane.taskId)) {
      // Revalidate the live PTY above, but keep its binding and assigned Task.
      // Only a real conversation switch should interrupt an active request.
      if (typeof agent.cwd === 'string' && isAbsolute(agent.cwd)) previous.cwd = agent.cwd
      return
    }
    if (source !== 'compact' && (source === 'clear' || !previous || conversationKey(previous) !== id)) {
      if (previous) this.sessions.agentSignal(sessionId, 'resolved')
      this.sessions.agentSignal(sessionId, 'interrupt')
    }
    const owner = this.owners.get(sessionId)
    const ownsPrevious = owner && owner.taskId === pane.taskId
    if (source === 'compact' && previous && conversationKey(previous) !== id) return
    let result: AgentResume | undefined
    if (saved && this.tasks.has(saved.taskId)) {
      if (pane.taskId && pane.taskId !== saved.taskId && !ownsPrevious) {
        // A manually assigned Task must never be replaced by an unrelated resume.
        if (previous) this.bound.delete(conversationKey(previous))
        return { status: 'conflict', taskId: saved.taskId }
      }
      this.layout.assignTask(sessionId, saved.taskId)
      this.owners.set(sessionId, { id, taskId: saved.taskId })
      result = { status: 'restored', taskId: saved.taskId }
    } else if (ownsPrevious && source !== 'compact' && (owner.id !== id || source === 'clear')) {
      // We switched conversations, not Tasks. Keep the old conversation's
      // durable link, but don't show it in the new conversation.
      this.layout.assignTask(sessionId, undefined, owner.taskId)
      this.owners.delete(sessionId)
    } else if (source === 'startup' && pane.taskId) {
      // A restored Task shell or worker can be assigned before its CLI starts.
      // An explicitly assigned primary Task still wins over unrelated /resume.
      this.checkTarget(agent, pane.taskId)
      this.store.set(agent, pane.taskId, pane.tabId)
      if (this.tasks.get(pane.taskId).parentTaskId) this.owners.set(sessionId, { id, taskId: pane.taskId })
    }
    this.bind(agent, sessionId)
    return result
  }
}
