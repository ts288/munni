import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { TerminalSession } from '../shared/types'
import type { QuickSnapshot } from '../shared/quick'
import { Icon } from './icons'

const { quick } = window.munni
const Answer = memo(function Answer({ text }: { text: string }) {
  return <article className="quick-answer">
    <Markdown skipHtml remarkPlugins={[remarkGfm]} components={{
      img: () => null,
      a: ({ children }) => <span>{children}</span>,
    }}>{text}</Markdown>
  </article>
})

const status = {
  ready: '', starting: '에이전트 연결 중', running: '작업 중', waiting: '승인 또는 입력 대기 중',
  unavailable: '본창에서 터미널을 확인해 주세요.', done: '작업 완료', error: '작업이 중단됐어요.',
}

export function QuickChat({ session, tabId, focus, reveal }: {
  session: TerminalSession; tabId: string; focus: number; reveal: () => void
}) {
  const { id: sessionId, paneId, agentState, agent } = session
  const [chat, setChat] = useState<QuickSnapshot>()
  const [error, setError] = useState('')
  const [draft, setDraft] = useState('')
  const [draftOwner, setDraftOwner] = useState('')
  const [sending, setSending] = useState(false)
  const [revision, refresh] = useState(0)
  const busy = useRef(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const history = useRef<HTMLDivElement>(null)
  const bottom = useRef(true)

  useEffect(() => {
    let disposed = false
    let seq = 0
    let timer: number
    async function read() {
      const n = ++seq
      clearTimeout(timer)
      try {
        const snapshot = await quick.show({ sessionId, paneId, tabId })
        if (disposed || seq !== n) return
        setChat(snapshot)
        // A new prompt can become ready without a change in agent state.
        if (['starting', 'unavailable', 'running', 'waiting'].includes(snapshot.state)) {
          timer = window.setTimeout(read, snapshot.state === 'starting' ? 400 : 2000)
        }
      } catch {
        if (!disposed && seq === n) setChat({ state: 'unavailable', messages: [], conversation: '' })
      }
    }
    const unsubscribe = quick.onChanged(id => { if (id === sessionId) void read() })
    void read()
    return () => { disposed = true; clearTimeout(timer); unsubscribe() }
  }, [sessionId, paneId, tabId, agentState, agent, revision, focus])

  useLayoutEffect(() => {
    const el = history.current
    if (el && bottom.current) el.scrollTop = el.scrollHeight
  }, [chat, sending, error])
  useLayoutEffect(() => { input.current?.focus() }, [focus])
  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = el.scrollHeight + 'px'
  }, [draft])

  const state = chat?.state ?? 'starting'
  const blocked = state === 'waiting' || state === 'unavailable'
  const ready = !!chat?.conversation && ['ready', 'done', 'error'].includes(state)
  const changed = ready && !!draftOwner && draftOwner !== chat?.conversation
  const canSend = ready && !changed && !sending && !!draft.trim()
  const label = agent === 'codex' ? 'Codex' : agent === 'claude' ? 'Claude Code' : '에이전트'
  async function submit(hide: boolean) {
    if (!canSend || !chat || busy.current) return
    busy.current = true
    setSending(true)
    setError('')
    try {
      await quick.send({ sessionId, paneId, tabId, conversation: chat.conversation, text: draft })
      bottom.current = true
      setDraft('')
      setDraftOwner('')
      if (hide) window.close()
      else input.current?.focus()
    } catch (reason) {
      setError(String(reason).split('Error: ').at(-1) || '메시지를 보내지 못했어요.')
    } finally {
      busy.current = false
      setSending(false)
      refresh(n => n + 1)
    }
  }

  return <section className="quick-chat" data-pane-id={paneId}>
    <div className="quick-history" role="log" aria-label="대화" ref={history} onScroll={event => {
      const el = event.currentTarget
      bottom.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48
    }}>
      {chat?.messages.map((message, index) => message.role === 'user'
        ? <div className="quick-user" key={index}>{message.text}</div>
        : <Answer key={index} text={message.text} />)}
      {status[state] && <div role="status" className={'quick-status ' + state}>
        {status[state]}
        {blocked && <button type="button" onClick={reveal}>본창 열기 <Icon name="expand" size={14} /></button>}
      </div>}
    </div>
    {changed && <p className="quick-error" role="alert">본창에서 대화가 바뀌었어요. <button
      onClick={() => setDraftOwner(chat?.conversation ?? '')}>이 대화에서 초안 사용</button></p>}
    {error && <p className="quick-error" role="alert">{error}</p>}
    <div className="quick-composer">
      <textarea ref={input} aria-label="메시지" placeholder={label + '에게 메시지 보내기'} rows={1} maxLength={32000}
        value={draft} readOnly={sending} onChange={event => {
          setDraft(event.target.value)
          if (!event.target.value) setDraftOwner('')
          else if (!draftOwner && chat?.conversation) setDraftOwner(chat.conversation)
        }}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
          event.preventDefault()
          if (!event.repeat) void submit(event.metaKey || event.ctrlKey)
        }} />
      <button type="button" disabled={!canSend} title="전송" aria-label="전송" onClick={() => void submit(false)}>
        <Icon name="send" size={19} />
      </button>
    </div>
  </section>
}
