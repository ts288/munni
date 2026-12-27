import { randomUUID } from 'node:crypto'
import { internalPrompt, type QuickMessage, type QuickSend, type QuickSnapshot, type QuickTarget } from '../shared/quick'
import type { AgentStart, AgentSignal } from '../shared/types'
import { conversationKey } from '../runtime/conversation-store'
import type { AgentLinks } from './agent-links'
import type { Layout } from './layout'
import type { SessionManager } from './session-manager'
import { readTranscript, recent } from './quick-transcript'

type Chat = {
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
  constructor(private sessions: SessionManager, private layout: Layout, private agents: AgentLinks,
    private changed: (id: string) => void) {}

  remove(id: string) { this.chats.delete(id) }

  bind(agent: AgentStart & { transcriptPath?: string }) {
    const id = agent.sessionId
    if (!this.sessions.info(id).quick) return
    const current = this.agents.caller(id)
    const key = conversationKey(agent)
    if (!current || conversationKey(current) !== key) return
    if (agent.source !== 'clear' && this.chats.get(id)?.key === key) return
    const launch = this.chats.get(id)
    const chat: Chat = launch && !launch.key && launch.pending && agent.source === 'startup'
      ? { ...launch, key, path: agent.transcriptPath }
      : { key, token: randomUUID(), messages: [], path: agent.transcriptPath }
    this.chats.set(id, chat)
    this.changed(id)
    if (chat.path && agent.source !== 'clear') {
      void readTranscript(agent, chat.path).then(history => {
        if (!history.length || this.chats.get(id) !== chat) return
        const live = chat.messages
        let n = Math.min(live.length, history.length)
        while (n && !history.slice(-n).every((m, i) => m.role === live[i].role && m.text === live[i].text)) n--
        chat.messages = recent([...history, ...live.slice(n)])
        this.changed(id)
      }).catch(() => {}) // Live hooks still work when no local transcript is available.
    }
  }

  signal(agent: AgentStart & { signal: AgentSignal; quickText?: string; turnId?: string; transcriptPath?: string }) {
    const { sessionId: id, signal, turnId } = agent
    const chat = this.chats.get(id)
    if (!chat || chat.key !== conversationKey(agent)) return
    const text = typeof agent.quickText === 'string' ? agent.quickText.slice(0, 100_000) : ''
    if (signal === 'submit') {
      if (turnId && chat.turn === turnId && !chat.pending) return
      chat.turn = turnId
      chat.stopped = chat.interrupted = false
      chat.hidden = !chat.pending && (!text.trim() || internalPrompt(text))
      if (!chat.hidden && !chat.pending) chat.messages.push({ role: 'user', text })
      chat.pending = undefined
    } else if (signal === 'stop' || signal === 'interrupt') {
      if (chat.stopped || (turnId && chat.turn && turnId !== chat.turn)) return
      chat.pending = undefined
      chat.stopped = true
      chat.interrupted = signal === 'interrupt'
      if (!chat.hidden && !chat.interrupted) {
        if (text.trim()) chat.messages.push({ role: 'assistant', text })
        else {
          const file = agent.transcriptPath ?? chat.path
          const last = chat.messages.at(-1)
          if (file && last?.role === 'user') void readTranscript(agent, file).then(history => {
            const reply = history.at(-1)
            if (this.chats.get(id) === chat && chat.messages.at(-1) === last && history.at(-2)?.text === last.text &&
                reply?.role === 'assistant') {
              chat.messages = recent([...chat.messages, reply])
              this.changed(id)
            }
          }).catch(() => {})
        }
      }
    }
    chat.messages = recent(chat.messages)
    this.changed(id)
  }

  show({ sessionId: id, paneId, tabId }: QuickTarget): QuickSnapshot {
    const pane = this.layout.current(id)
    const session = this.sessions.info(id)
    if (!tabId || pane.tabId !== tabId || pane.paneId !== paneId || !session.quick || session.processStatus !== 'running') {
      throw new Error('빠른 세션이 변경되었어요. 새 세션을 열어 주세요.')
    }
    const agent = this.agents.caller(id)
    let chat = this.chats.get(id)
    // Codex can defer SessionStart until the very first submit. Permit one
    // message to the new foreground CLI only, never to a restored or reused shell.
    const start = this.sessions.quickStart(id)
    if (!agent && start === 'codex' && !chat?.key && this.sessions.foreground(id) === start) {
      if (!chat) {
        chat = { token: randomUUID(), messages: [] }
        this.chats.set(id, chat)
      }
      const state = this.sessions.quickState(id, start)
      if (chat.pending && state !== 'waiting') {
        return { conversation: chat.token, messages: chat.messages, state: Date.now() - chat.pending < 15000 ? 'running' : 'unavailable' }
      }
      return { conversation: chat.token, messages: chat.messages, state }
    }
    if (!chat || !agent || chat.key !== conversationKey(agent)) {
      const waiting = start && this.sessions.quickState(id, start) === 'waiting'
      return { conversation: '', messages: [], state: waiting ? 'waiting' :
        Date.now() - session.createdAt < 15000 ? 'starting' : 'unavailable' }
    }
    const state = this.sessions.quickState(id, agent.provider)
    if (chat.pending && Date.now() - chat.pending >= 15_000) chat.pending = undefined
    return { conversation: chat.token, messages: chat.messages,
      state: state === 'waiting' ? state : chat.pending ? 'running' : state === 'ready' && chat.interrupted ? 'error' : state }
  }

  send(input: QuickSend) {
    const { sessionId: id, conversation, text } = input
    const current = this.show(input)
    if (!conversation || conversation !== current.conversation || !['ready', 'done', 'error'].includes(current.state)) {
      throw new Error('대화가 바뀌었거나 입력할 수 없는 상태예요. 본창에서 확인해 주세요.')
    }
    if (typeof text !== 'string' || !text.trim() || text.length > 32000 || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text)) {
      throw new Error('메시지는 제어 문자 없이 32,000자까지 보낼 수 있어요.')
    }
    const chat = this.chats.get(id)!
    this.sessions.write(id, '\x1b[200~' + text + '\x1b[201~\r')
    chat.pending = Date.now()
    chat.stopped = chat.hidden = chat.interrupted = false
    chat.messages = recent([...chat.messages, { role: 'user', text }])
    this.changed(id)
  }
}
