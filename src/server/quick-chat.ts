import type { CodexRuntime, CodexSession } from './codex-runtime'
import type { CodexRequests } from './codex-requests'
import { HistoryClient, LiveHistory, readHistory, readTurns } from './chat-history'
import type { ChatResponse, ChatSource, ChatStop, RequestTarget, WorkerCompletion } from '../shared/quick'
import { createHash, randomUUID } from 'node:crypto'
import { internalPrompt, uncertainDelivery, type QuickMessage, type QuickSend, type QuickTarget } from '../shared/quick'
import type { AgentStart, AgentSignal } from '../shared/types'
import { conversationKey } from '../runtime/conversation-store'
import { CodexAppError } from '../runtime/codex-app'
import type { AgentLinks } from './agent-links'
import type { Layout } from './layout'
import type { SessionManager } from './session-manager'
import { readTranscript, recent } from './quick-transcript'

type Live = {
  member: CodexSession
  history: LiveHistory
  unsubscribe: () => void
  version: number
  stopping?: string
  checking?: boolean
  terminalInputAt?: number
  terminalSubmitAt?: number
  discardDraft?: () => void
}

type Chat = {
  live?: Live
  source?: string
  complete?: ChatSource['complete']
  latest?: string
  after?: string
  awaiting?: boolean
  apiRunning?: boolean
  hasSubmit?: boolean
  submitted?: string
  received?: string[]
  sendId?: string
  expectedText?: string
  deadline?: NodeJS.Timeout
  boundAt?: number
  input?: { at: number }
  initialized?: boolean
  knownBaseline?: boolean
  unconfirmed?: string
  failed?: boolean
  refreshed?: number
  reading?: AbortController
  timer?: NodeJS.Timeout
  revision?: number
  seen?: Set<string>
  key?: string
  token: string
  messages: QuickMessage[]
  path?: string
  turn?: string
  pending?: number
  hidden?: boolean
  stopped?: boolean
  interrupted?: boolean
}

export class QuickChat {
  private chats = new Map<string, Chat>()
  private readonly history = new HistoryClient()
  constructor(
    private sessions: SessionManager,
    private layout: Layout,
    private agents: AgentLinks,
    private changed: (id: string) => void,
    private codex?: Pick<CodexRuntime, 'session' | 'subscribe' | 'request'>,
    private requests?: CodexRequests,
    private completions?: (viewer: CodexSession, taskId?: string | null) => WorkerCompletion[],
  ) {}

  // Server startup needs no history process. HistoryClient connects on list.
  start() {}

  dispose() {
    for (const id of this.chats.keys()) this.remove(id)
    this.history.dispose()
  }

  remove(id: string) {
    const chat = this.chats.get(id)
    if (chat?.live) this.requests?.remove(chat.live.member)
    chat?.live?.unsubscribe()
    chat?.reading?.abort()
    clearTimeout(chat?.timer)
    clearTimeout(chat?.deadline)
    this.chats.delete(id)
  }

  ended(id: string, turnId?: string) {
    const chat = this.chats.get(id)
    if (chat?.live) return !!turnId && chat.live.history.ended(turnId)
    // Restored turns may have no local Stop. Once a new prompt is submitted,
    // a delayed hook for its baseline must not finish the new request.
    return !!turnId && (turnId === chat?.after || chat?.seen?.has(turnId))
  }

  private discardDraft(live: Live) {
    const discard = live.discardDraft
    live.discardDraft = undefined
    // A failed PTY cleanup must never turn an accepted RPC into a failed send.
    try { discard?.() } catch { /* Terminal closed during the receipt. */ }
  }

  private settle(chat: Chat, submitted: boolean) {
    if (!chat.pending && !(submitted && chat.unconfirmed)) return
    clearTimeout(chat.deadline)
    if (submitted) {
      if (chat.live) this.discardDraft(chat.live)
      chat.submitted = chat.sendId
      chat.unconfirmed = chat.expectedText = undefined
    } else chat.unconfirmed = chat.sendId
    chat.pending = undefined
  }

  // A PTY submit invalidates the previous answer. No key or terminal draft
  // leaves SessionManager. A later manual submission cannot acknowledge ours.
  input(id: string) {
    const chat = this.chats.get(id)
    if (!chat || (chat.key && !chat.source)) return
    if (chat.live) {
      // Enter alone can also select a menu entry. Wait for a new user item.
      chat.live.terminalInputAt = Date.now()
      return
    }
    this.settle(chat, false)
    chat.expectedText = undefined
    chat.after = chat.latest
    chat.input = { at: Math.floor(Date.now() / 1000) }
    chat.knownBaseline = !chat.key || chat.initialized
    chat.hasSubmit = chat.awaiting = true
    chat.turn = chat.complete = undefined
    chat.stopped = chat.interrupted = chat.hidden = false
    this.changed(id)
    if (chat.source) this.refresh(id, chat)
  }

  async recordingTurn(id: string, threadId: string) {
    const chat = this.chats.get(id)
    if (!chat || chat.source !== threadId) return
    if (chat.live) {
      if (!this.current(chat, chat.live)) return
      const turn = chat.live.history.snapshot()
      if (turn.direct && turn.status === 'inProgress') return turn.latest
      return
    }
    if (!this.sessions.codexWorking(id)) return
    const input = chat.input
    const turn = await readHistory(threadId, AbortSignal.timeout(3500), this.history, true)
    if (this.chats.get(id) !== chat || input !== chat.input || !this.sessions.codexWorking(id) ||
        !turn.latest || !turn.direct || !turn.unfinished || chat.seen?.has(turn.latest) ||
        !turn.startedAt || turn.startedAt < (input?.at ?? chat.boundAt ?? 0) - 5 ||
        (chat.hasSubmit && turn.latest === chat.after)) return
    return turn.latest
  }

  private current(chat: Chat, live: Live) {
    const { member } = live
    const id = member.sessionId
    if (this.chats.get(id) !== chat || this.codex?.session(id) !== member ||
        this.sessions.codexSuspended(id) || member.threadId !== chat.source) return false
    const agent = this.agents.caller(id)
    return !!agent && conversationKey(agent) === chat.key
  }

  private publish(chat: Chat, live: Live) {
    clearTimeout(chat.timer)
    chat.timer = undefined
    const history = live.history.snapshot()
    if (history.latest !== chat.latest) {
      live.version++
      live.stopping = undefined
    }
    chat.latest = history.latest
    chat.apiRunning = history.status === 'inProgress'
    chat.interrupted = history.status === 'failed' || history.status === 'interrupted'
    chat.stopped = !!history.latest && !chat.apiRunning
    chat.turn = history.latest
    chat.messages = history.messages
    chat.received = history.received
    if (chat.sendId && history.received.includes(chat.sendId)) this.settle(chat, true)
    chat.complete = history.complete
    this.changed(live.member.sessionId)
  }

  private load(chat: Chat, live: Live) {
    if (chat.reading) return
    const read = chat.reading = new AbortController()
    void readTurns(chat.source!, read.signal,
      (params, signal) => this.codex!.request(live.member, 'thread/turns/list', params, signal))
      .then(turns => {
        if (!this.current(chat, live)) return
        live.history.fill(turns)
        this.requests?.history(live.member, turns)
        chat.failed = false
      })
      .catch(() => { chat.failed = true })
      .finally(() => {
        chat.reading = undefined
        if (this.current(chat, live)) this.publish(chat, live)
      })
  }

  private attach(chat: Chat, member: CodexSession) {
    const history = new LiveHistory(chat.source!, clientId => {
      if (live.terminalInputAt === undefined || (clientId && clientId === chat.sendId)) return
      live.terminalSubmitAt = live.terminalInputAt
      live.terminalInputAt = undefined
    })
    const unsubscribe = this.codex!.subscribe(member, event => {
      if (!this.current(chat, live) || !history.receive(event)) return
      // Coalesce token bursts without delaying lifecycle or user events.
      if (event.method === 'item/agentMessage/delta') {
        chat.timer ??= setTimeout(() => {
          if (this.current(chat, live)) this.publish(chat, live)
        }, 32).unref()
      } else this.publish(chat, live)
    })
    const live: Live = chat.live = { member, history, unsubscribe, version: 0 }
    this.load(chat, live)
  }

  private refresh(id: string, chat: Chat, retry = 0) {
    if (!chat.source) return
    clearTimeout(chat.timer)
    if (!retry) chat.revision = (chat.revision ?? 0) + 1
    if (chat.reading) return
    const revision = chat.revision
    const started = Date.now()
    const report = (diagnostic: CodexAppError['diagnostic']) => {
      console.warn('[codex-history]', JSON.stringify({
        at: new Date().toISOString(), session: id.slice(0, 8), attempt: retry + 1,
        elapsedMs: Date.now() - started, ...diagnostic,
      }))
    }
    chat.reading = new AbortController()
    // Only bootstrap the scrollback once. Submits (including a deferred
    // SessionStart), retries, Stop and view refreshes share the cached turns.
    const latestOnly = !!(chat.initialized || chat.input)
    void readHistory(chat.source, chat.reading.signal, this.history, latestOnly)
      .then((history) => {
        if (this.chats.get(id) !== chat) return
        if (revision !== chat.revision) {
          // A submit can race the very first page load. Keep its scrollback,
          // but let the queued one-turn read confirm the new prompt.
          if (!latestOnly && chat.input) {
            const older = !history.latest || (history.startedAt !== undefined && history.startedAt < chat.input.at)
            chat.messages = older ? history.messages : history.messages.filter(m => m.turnId !== history.latest)
            if (older) {
              chat.latest = chat.after = history.latest
              chat.knownBaseline = true
            }
          }
          return
        }
        // A delayed history write can be new to this cache yet older than the
        // pending prompt. It cannot acknowledge the send or clear its draft.
        if (chat.expectedText && chat.input && history.startedAt !== undefined && history.startedAt < chat.input.at) return
        if (
          chat.awaiting &&
          (!history.latest || (chat.turn ? history.latest !== chat.turn : history.latest === chat.after))
        )
          return
        if (history.latest || !chat.latest) {
          const latest = history.latest
          if (latestOnly && latest && latest !== chat.latest &&
              (latest === chat.after || chat.messages.some(m => m.turnId === latest))) return
          if (chat.expectedText) {
            const fresh = chat.knownBaseline || chat.turn === latest ||
              (history.startedAt !== undefined && chat.input && history.startedAt > chat.input.at)
            const matches = latest && latest !== chat.after && history.direct && fresh &&
              history.messages.some(m => m.turnId === latest && m.role === 'user' && m.itemId &&
                m.text.trim() === chat.expectedText)
            if (matches) this.settle(chat, true)
            else if (chat.pending) return
          }
          chat.initialized = true
          if (!latestOnly) chat.messages = history.messages
          else if (latest && history.messages.length) {
            // A partial read may omit even the user item. Never remove the
            // last known copy of a turn until its replacement is available.
            const updated = new Set(history.messages.map(m => m.turnId))
            chat.messages = recent([...chat.messages.filter(m => !updated.has(m.turnId)), ...history.messages])
          }
          chat.latest = history.latest
          chat.failed = false
          chat.apiRunning = history.status === 'inProgress'
          chat.awaiting = chat.apiRunning || !!chat.pending ||
            (!!chat.stopped && !chat.interrupted && !!history.unfinished)
          if (chat.stopped && !chat.turn && history.latest) {
            chat.turn = history.latest
            ;(chat.seen ??= new Set()).add(history.latest)
          }
          if (chat.stopped && !chat.interrupted && history.status === 'completed' && history.direct && !history.complete)
            chat.awaiting = true
          if (chat.stopped && !chat.awaiting && history.latest && chat.turn && history.latest !== chat.turn) {
            chat.stopped = chat.hidden = chat.interrupted = false
          }
          chat.complete = chat.interrupted || chat.awaiting || chat.hidden ? undefined : history.complete
        }
      })
      .catch(error => {
        if (this.chats.get(id) !== chat || chat.reading?.signal.aborted) return
        chat.failed = true
        report(error instanceof CodexAppError ? error.diagnostic : { stage: 'history', reason: 'unexpected' })
      })
      .finally(() => {
        if (this.chats.get(id) !== chat) return
        chat.reading = undefined
        if (chat.revision !== revision) return this.refresh(id, chat)
        chat.refreshed = Date.now()
        const delays = [180, 450, 1100, 2500, 5000]
        if ((chat.failed || chat.pending || (chat.awaiting && (chat.stopped || chat.hasSubmit))) && retry < delays.length) {
          chat.timer = setTimeout(() => this.refresh(id, chat, retry + 1), delays[retry])
          chat.timer.unref()
        } else if (chat.stopped && chat.awaiting && !chat.failed) {
          chat.failed = true
          report({ stage: 'sync', reason: 'turn-not-confirmed' })
        }
        this.changed(id)
      })
  }

  bind(agent: AgentStart & { transcriptPath?: string }) {
    const id = agent.sessionId
    if (!this.sessions.info(id).quick && agent.provider !== 'codex') return
    const current = this.agents.caller(id)
    const key = conversationKey(agent)
    if (!current || conversationKey(current) !== key) return
    const launch = this.chats.get(id)
    const repeated = agent.provider === 'codex' ? agent.source !== 'clear' : ['compact', 'startup'].includes(agent.source ?? '')
    const member = agent.provider === 'codex' ? this.codex?.session(id) : undefined
    if (agent.provider === 'codex' && this.sessions.managedCodex?.(id) && !member) return
    if (member && (member.threadId !== agent.conversationId || this.sessions.codexSuspended(id))) return
    if (launch?.key === key && repeated && launch.live?.member === member) {
      if (launch.live) return
      if (agent.source === 'resume' && launch.source) this.refresh(id, launch)
      return
    }
    const reuse = launch && !launch.key && agent.source === 'startup'
    if (!reuse) this.remove(id)
    const chat: Chat = reuse ? launch : { token: randomUUID(), messages: [] }
    chat.key = key
    chat.path = agent.transcriptPath
    chat.boundAt = Math.floor(Date.now() / 1000)
    this.chats.set(id, chat)
    if (agent.provider === 'codex') {
      chat.source = agent.conversationId
      chat.path = undefined
      if (member) this.attach(chat, member)
      else this.refresh(id, chat)
      this.changed(id)
      return
    }
    this.changed(id)
    if (chat.path && agent.source !== 'clear') {
      void readTranscript(agent, chat.path)
        .then((history) => {
          if (!history.length || this.chats.get(id) !== chat) return
          const live = chat.messages
          let n = Math.min(live.length, history.length)
          while (n && !history.slice(-n).every((m, i) => m.role === live[i].role && m.text === live[i].text)) n--
          chat.messages = recent([...history, ...live.slice(n)])
          this.changed(id)
        })
        .catch(() => {}) // Live hooks still work when no local transcript is available.
    }
  }

  signal(
    agent: AgentStart & {
      signal: AgentSignal
      internal?: boolean
      quickText?: string
      turnId?: string
      transcriptPath?: string
    }
  ) {
    const { sessionId: id, signal, turnId } = agent
    const chat = this.chats.get(id)
    if (!chat || chat.live || chat.key !== conversationKey(agent)) return
    if (chat.source) {
      if (signal === 'stop' || signal === 'interrupt') {
        if (chat.stopped && (!turnId || chat.turn === turnId)) return
        if (turnId) (chat.seen ??= new Set()).add(turnId)
        if (!chat.hasSubmit && !chat.awaiting && !turnId && !chat.turn) chat.after = chat.latest
        chat.hasSubmit = false
        chat.turn = turnId ?? chat.turn
        chat.stopped = true
        chat.interrupted = signal === 'interrupt'
        chat.awaiting = true
        chat.complete = undefined
      } else return
      this.changed(id)
      this.refresh(id, chat)
      return
    }
    const text = typeof agent.quickText === 'string' ? agent.quickText.slice(0, 100_000) : ''
    if (signal === 'submit') {
      if (turnId && chat.turn === turnId && !chat.pending) return
      chat.turn = turnId
      chat.stopped = chat.interrupted = false
      chat.hidden = !chat.pending && (!text.trim() || internalPrompt(text))
      if (chat.pending) chat.submitted = chat.sendId
      if (!chat.hidden && !chat.pending) chat.messages.push({ role: 'user', text })
      chat.pending = undefined
    } else if (signal === 'stop' || signal === 'interrupt') {
      if (chat.stopped || (turnId && chat.turn && turnId !== chat.turn)) return
      // An interrupt can arrive before the Claude submit hook. Release the
      // pending send without clearing a draft whose delivery wasn't confirmed.
      this.settle(chat, false)
      chat.stopped = true
      chat.interrupted = signal === 'interrupt'
      if (!chat.hidden && !chat.interrupted) {
        if (text.trim()) chat.messages.push({ role: 'assistant', text })
        else {
          const file = agent.transcriptPath ?? chat.path
          const last = chat.messages.at(-1)
          if (file && last?.role === 'user')
            void readTranscript(agent, file)
              .then((history) => {
                const reply = history.at(-1)
                if (
                  this.chats.get(id) === chat &&
                  chat.messages.at(-1) === last &&
                  history.at(-2)?.text === last.text &&
                  reply?.role === 'assistant'
                ) {
                  chat.messages = recent([...chat.messages, reply])
                  this.changed(id)
                }
              })
              .catch(() => {})
        }
      }
    }
    chat.messages = recent(chat.messages)
    this.changed(id)
  }

  show({ sessionId: id, paneId, tabId }: QuickTarget, main = false, recover = false, source: 'chat' | 'worker' = 'chat'): ChatSource {
    const pane = this.layout.current(id)
    const session = this.sessions.info(id)
    if (
      !tabId ||
      pane.tabId !== tabId ||
      pane.paneId !== paneId ||
      (!session.quick && !main) ||
      session.processStatus !== 'running'
    ) {
      throw new Error('빠른 세션이 변경되었어요. 새 세션을 열어 주세요.')
    }
    if (!session.quick && this.sessions.foreground(id) !== 'codex')
      return { state: 'unavailable', conversation: '', messages: [] }
    const agent = this.agents.caller(id)
    const member = this.codex?.session(id)
    if ((member || this.sessions.managedCodex?.(id) || this.chats.get(id)?.live) &&
        (!member || this.sessions.codexSuspended(id) || agent?.provider !== 'codex' ||
          member.threadId !== agent.conversationId))
      return { state: 'unavailable', conversation: '', messages: [] }
    if (agent?.provider === 'codex' && (this.chats.get(id)?.key !== conversationKey(agent) ||
        this.chats.get(id)?.live?.member !== member)) {
      this.bind({ ...agent, sessionId: id, paneId, source: 'resume' })
    }
    let chat = this.chats.get(id)
    // Codex can defer SessionStart until the very first submit. Permit one
    // message to the new foreground CLI only, never to a restored or reused shell.
    const start = this.sessions.quickStart(id)
    if (!agent && !chat?.key && (this.sessions.firstCodexInput(id) || chat?.pending || chat?.unconfirmed)) {
      if (!chat) {
        chat = { token: randomUUID(), messages: [] }
        this.chats.set(id, chat)
      }
      const state = this.sessions.quickState(id, 'codex')
      const stopVersion = state === 'running' ? this.sessions.stopVersion(id) : undefined
      return {
        conversation: chat.token,
        messages: chat.messages,
        pending: !!chat.pending,
        unconfirmed: chat.unconfirmed,
        stopVersion,
        state: state === 'waiting' || state === 'running' ? state :
          chat.pending ? (Date.now() - chat.pending < 15000 ? 'running' : 'unavailable') :
          chat.unconfirmed ? 'unavailable' : state,
      }
    }
    if (!chat || !agent || chat.key !== conversationKey(agent)) {
      const waiting = start && this.sessions.quickState(id, start) === 'waiting'
      return {
        conversation: '',
        messages: [],
        state: waiting ? 'waiting' : Date.now() - session.createdAt < 15000 ? 'starting' : 'unavailable',
      }
    }
    const direct = source === 'chat' && !!chat.live
    const cue = this.sessions.quickState(id, agent.provider, direct)
    let state: ChatSource['state'] = cue
    let stopVersion: number | undefined
    if (chat.live) {
      if (cue === 'running' && this.sessions.stopVersion(id, direct) === undefined) state = 'unavailable'
      else if (cue !== 'waiting' && cue !== 'unavailable' && cue !== 'starting') {
        if (chat.apiRunning) {
          state = 'running'
          if (!chat.live.stopping) stopVersion = chat.live.version
        } else if (!chat.latest && chat.reading) state = 'starting'
        else if (chat.interrupted) state = 'error'
        else if (chat.stopped) state = 'done'
      }
      if (recover && chat.failed) this.load(chat, chat.live)
      else if (recover && chat.unconfirmed) this.checkReceipt(chat, chat.live)
    } else {
      const running = chat.apiRunning && (cue === 'ready' || cue === 'done')
      if (running) state = 'running'
      if (cue === 'running') stopVersion = this.sessions.stopVersion(id)
      if ((recover || running) && !chat.reading && Date.now() - (chat.refreshed ?? 0) > 1500) this.refresh(id, chat)
    }
    const connected = this.sessions.foreground(id) === agent.provider
    if (chat.live && !connected) {
      state = 'unavailable'
      stopVersion = undefined
    }
    const complete =
      connected && !chat.failed && !chat.pending && !['waiting', 'running', 'error'].includes(state)
        ? chat.complete
        : undefined
    const viewer = chat.live && connected ? chat.live.member : undefined
    const activity = viewer ? [
      ...this.requests?.answeredQuestions(viewer, chat.messages) ?? [],
      ...this.completions?.(viewer, session.taskId) ?? [],
    ] : undefined
    return {
      conversation: chat.token,
      requests: viewer ? this.requests?.list(viewer, chat.messages) : undefined,
      workerRunning: viewer && this.requests?.hasRunningWorker(viewer),
      activity: activity?.length ? activity : undefined,
      messages: chat.messages,
      complete,
      terminalConfirmed: !!complete && !!chat.stopped && chat.turn === complete.turnId,
      terminalSubmitAt: chat.live?.terminalSubmitAt,
      submitted: chat.submitted,
      received: chat.received,
      unconfirmed: chat.unconfirmed,
      taskId: session.taskId,
      connected,
      quick: session.quick,
      threadId: chat.source,
      historyError: chat.failed,
      conversationRef: createHash('sha256').update(chat.key).digest('hex'),
      pending: !!chat.pending,
      stopVersion,
      steerVersion: chat.live && !chat.pending ? stopVersion : undefined,
      state:
        state === 'waiting' || state === 'running'
          ? state
          : chat.pending
            ? Date.now() - chat.pending < 15000
              ? 'running'
              : 'unavailable'
            : state === 'ready' && chat.interrupted
              ? 'error'
              : state,
    }
  }

  private viewer(input: RequestTarget, main: boolean) {
    const source = this.show(input, main)
    const live = this.chats.get(input.sessionId)?.live
    if (!source.connected || !input.conversation || input.conversation !== source.conversation ||
        !live || !this.requests || !source.requests?.some(r => r.ref === input.ref))
      throw new Error('요청이 끝났거나 대화가 바뀌었어요.')
    return { member: live.member, requests: this.requests }
  }

  respond(input: ChatResponse, main: boolean) {
    const { member, requests } = this.viewer(input, main)
    return requests.respond(member, input.ref, input.answer)
  }

  requestPane(input: RequestTarget, main: boolean) {
    const { member, requests } = this.viewer(input, main)
    return requests.pane(member, input.ref)
  }

  stop(input: ChatStop, main = false) {
    // Pending delivery and cached history can both say "running" on an idle
    // prompt. Only the live foreground agent can authorize an interrupt.
    const current = this.show(input, main)
    if (!input.conversation || input.conversation !== current.conversation || current.state !== 'running' ||
        current.stopVersion === undefined || input.stopVersion !== current.stopVersion) {
      throw new Error('작업이 끝났거나 변경되어 정지할 수 없어요.')
    }
    const chat = this.chats.get(input.sessionId)!
    if (chat.live) return this.interrupt(chat, chat.live)
    this.sessions.write(input.sessionId, '\x03')
    this.changed(input.sessionId)
  }

  private async interrupt(chat: Chat, live: Live) {
    const turnId = chat.latest!
    live.stopping = turnId
    try {
      await this.codex!.request(live.member, 'turn/interrupt', { turnId }, AbortSignal.timeout(3500))
    } catch {
      if (this.current(chat, live) && live.stopping === turnId) {
        live.stopping = undefined
        this.changed(live.member.sessionId)
      }
      throw new Error('정지 요청을 확인하지 못했어요. 터미널을 확인해 주세요.')
    }
    if (!this.current(chat, live)) throw new Error('대화가 변경됐어요.')
    this.changed(live.member.sessionId)
  }

  // Reconcile an uncertain delivery by reading, never by retrying the write.
  private checkReceipt(chat: Chat, live: Live) {
    if (live.checking) return
    live.checking = true
    const before = chat.latest
    const expected = chat.unconfirmed
    void readTurns(chat.source!, AbortSignal.timeout(3500),
      (params, signal) => this.codex!.request(live.member, 'thread/turns/list', params, signal))
      .then(turns => {
        if (!expected || chat.unconfirmed !== expected || !this.current(chat, live)) return
        const turn = turns.find(t => t.items?.some(i => i.type === 'userMessage' && i.clientId === expected))
        if (!turn) return
        if (turn.id === turns[0]?.id && before === chat.latest && !live.history.ended(turn.id)) {
          live.history.receive({
            method: turn.status === 'inProgress' ? 'turn/started' : 'turn/completed',
            params: { threadId: chat.source, turn },
          })
        } else live.history.fill([turn], chat.after)
        this.publish(chat, live)
      })
      .catch(() => {}) // Keep the draft until a verified item arrives.
      .finally(() => { live.checking = false })
  }

  private async deliver(chat: Chat, live: Live, input: QuickSend, direct: boolean) {
    const { text, sessionId, sendId = randomUUID() } = input
    if (typeof sendId !== 'string' || !sendId || sendId.length > 128 ||
        chat.received?.includes(sendId) || chat.sendId === sendId)
      throw new Error('이미 전송했거나 올바르지 않은 메시지예요.')
    const before = chat.latest
    const steer = input.steerVersion !== undefined
    live.discardDraft = direct ? this.sessions.terminalDraft?.(sessionId) : undefined
    chat.after = before
    chat.sendId = sendId
    chat.pending = Date.now()
    chat.unconfirmed = undefined
    chat.complete = undefined
    const uncertain = () => {
      if (!this.current(chat, live) || chat.sendId !== sendId || !chat.pending) return
      this.settle(chat, false)
      this.checkReceipt(chat, live)
      this.changed(sessionId)
    }
    chat.deadline = setTimeout(uncertain, 15000).unref()
    this.changed(sessionId)
    try {
      const response = await this.codex!.request(live.member, steer ? 'turn/steer' : 'turn/start', {
        clientUserMessageId: sendId,
        input: [{ type: 'text', text, text_elements: [] }],
        ...(steer ? { expectedTurnId: before } : {}),
      }, AbortSignal.timeout(3500)) as { turn?: { id: string; status: string }; turnId?: string }
      if (!this.current(chat, live)) throw new Error(uncertainDelivery)
      if (chat.sendId !== sendId || chat.submitted === sendId) return
      if (steer) {
        if (response.turnId !== before) throw new Error(uncertainDelivery)
        this.discardDraft(live)
      } else {
        const turn = response.turn
        if (!turn?.id || !turn.status) throw new Error(uncertainDelivery)
        this.discardDraft(live)
        if (chat.latest === before || chat.latest === turn.id) {
          live.history.receive({ method: 'turn/started', params: { threadId: chat.source, turn } })
          this.publish(chat, live)
        }
      }
    } catch (error) {
      if (!this.current(chat, live)) throw new Error(uncertainDelivery)
      if (chat.submitted === sendId) return
      if (chat.sendId === sendId &&
          error instanceof CodexAppError && error.diagnostic.reason === 'rpc') {
        clearTimeout(chat.deadline)
        live.discardDraft = undefined
        chat.pending = chat.sendId = undefined
        this.publish(chat, live)
        throw new Error('Codex가 입력을 거절했어요. 현재 대화를 확인해 주세요.')
      }
      uncertain()
      throw new Error(uncertainDelivery)
    }
  }

  send(input: QuickSend, main = false, source: 'chat' | 'worker' = 'chat') {
    const { sessionId: id, conversation, text } = input
    const current = this.show(input, main, false, source)
    const allowed = input.steerVersion === undefined
      ? ['ready', 'done', 'error'].includes(current.state)
      : current.steerVersion === input.steerVersion
    if (!conversation || conversation !== current.conversation || !allowed || current.pending) {
      throw new Error('대화가 바뀌었거나 입력할 수 없는 상태예요. 본창에서 확인해 주세요.')
    }
    if (
      typeof text !== 'string' ||
      !text.trim() ||
      text.trimStart().startsWith('/') ||
      text.length > 32000 ||
      /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text)
    ) {
      throw new Error('메시지는 제어 문자 없이 32,000자까지 보낼 수 있어요.')
    }
    const chat = this.chats.get(id)!
    if (chat.live) return this.deliver(chat, chat.live, input, source === 'chat')
    const before = chat.input
    this.sessions.write(id, '\x1b[200~' + text + '\x1b[201~\r')
    chat.sendId = input.sendId
    if (chat.source || !chat.key) {
      if (chat.input === before) this.input(id)
      chat.expectedText = text.trim()
      chat.deadline = setTimeout(() => {
        if (this.chats.get(id) !== chat) return
        this.settle(chat, false)
        this.changed(id)
      }, 15000).unref()
    }
    chat.unconfirmed = undefined
    chat.complete = undefined
    chat.pending = Date.now()
    chat.stopped = chat.hidden = chat.interrupted = false
    if (!chat.source && chat.key) chat.messages = recent([...chat.messages, { role: 'user', text }])
    this.changed(id)
  }
}
