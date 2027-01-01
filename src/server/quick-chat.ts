import { HistoryClient, readHistory } from './chat-history'
import type { ChatSource, ChatStop } from '../shared/quick'
import { createHash, randomUUID } from 'node:crypto'
import { internalPrompt, type QuickMessage, type QuickSend, type QuickTarget } from '../shared/quick'
import type { AgentStart, AgentSignal } from '../shared/types'
import { conversationKey } from '../runtime/conversation-store'
import { CodexAppError } from '../runtime/codex-app'
import type { AgentLinks } from './agent-links'
import type { Layout } from './layout'
import type { SessionManager } from './session-manager'
import { readTranscript, recent } from './quick-transcript'

type Chat = {
  source?: string
  complete?: ChatSource['complete']
  latest?: string
  after?: string
  awaiting?: boolean
  apiRunning?: boolean
  hasSubmit?: boolean
  submitted?: string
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
    private changed: (id: string) => void
  ) {}

  start() {
    void this.history.start().catch(error => {
      const details = error instanceof CodexAppError ? error.diagnostic : { stage: 'launch', reason: 'unexpected' }
      console.warn('[codex-history]', JSON.stringify({ at: new Date().toISOString(), ...details }))
    })
  }

  dispose() {
    for (const id of this.chats.keys()) this.remove(id)
    this.history.dispose()
  }

  remove(id: string) {
    const chat = this.chats.get(id)
    chat?.reading?.abort()
    clearTimeout(chat?.timer)
    clearTimeout(chat?.deadline)
    this.chats.delete(id)
  }

  ended(id: string, turnId?: string) {
    const chat = this.chats.get(id)
    // Restored turns may have no local Stop. Once a new prompt is submitted,
    // a delayed hook for its baseline must not finish the new request.
    return !!turnId && (turnId === chat?.after || chat?.seen?.has(turnId))
  }

  private settle(chat: Chat, submitted: boolean) {
    if (!chat.pending && !(submitted && chat.unconfirmed)) return
    clearTimeout(chat.deadline)
    if (submitted) {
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
    if (!chat || chat.source !== threadId || !this.sessions.codexWorking(id)) return
    const input = chat.input
    const turn = await readHistory(threadId, AbortSignal.timeout(3500), this.history, true)
    if (this.chats.get(id) !== chat || input !== chat.input || !this.sessions.codexWorking(id) ||
        !turn.latest || !turn.direct || !turn.unfinished || chat.seen?.has(turn.latest) ||
        !turn.startedAt || turn.startedAt < (input?.at ?? chat.boundAt ?? 0) - 5 ||
        (chat.hasSubmit && turn.latest === chat.after)) return
    return turn.latest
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
    if (launch?.key === key && repeated) {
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
      this.refresh(id, chat)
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
    if (!chat || chat.key !== conversationKey(agent)) return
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

  show({ sessionId: id, paneId, tabId }: QuickTarget, main = false, recover = false): ChatSource {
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
    if (agent?.provider === 'codex' && this.chats.get(id)?.key !== conversationKey(agent)) {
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
    const cue = this.sessions.quickState(id, agent.provider)
    const running = chat.apiRunning && (cue === 'ready' || cue === 'done')
    const state = running ? 'running' : cue
    if ((recover || running) && !chat.reading && Date.now() - (chat.refreshed ?? 0) > 1500) this.refresh(id, chat)
    const connected = this.sessions.foreground(id) === agent.provider
    const complete =
      connected && !chat.failed && !chat.pending && !['waiting', 'running', 'error'].includes(state)
        ? chat.complete
        : undefined
    return {
      conversation: chat.token,
      messages: chat.messages,
      complete,
      terminalConfirmed: !!complete && !!chat.stopped && chat.turn === complete.turnId,
      submitted: chat.submitted,
      unconfirmed: chat.unconfirmed,
      taskId: session.taskId,
      connected,
      quick: session.quick,
      threadId: chat.source,
      historyError: chat.failed,
      conversationRef: createHash('sha256').update(chat.key).digest('hex'),
      pending: !!chat.pending,
      stopVersion: cue === 'running' ? this.sessions.stopVersion(id) : undefined,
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

  stop(input: ChatStop, main = false) {
    // Pending delivery and cached history can both say "running" on an idle
    // prompt. Only the live foreground agent can authorize an interrupt.
    const current = this.show(input, main)
    if (!input.conversation || input.conversation !== current.conversation || current.state !== 'running' ||
        current.stopVersion === undefined || input.stopVersion !== current.stopVersion) {
      throw new Error('작업이 끝났거나 변경되어 정지할 수 없어요.')
    }
    this.sessions.write(input.sessionId, '\x03')
    this.changed(input.sessionId)
  }

  send(input: QuickSend, main = false) {
    const { sessionId: id, conversation, text } = input
    const current = this.show(input, main)
    if (!conversation || conversation !== current.conversation || !['ready', 'done', 'error'].includes(current.state)) {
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
