import { memo, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { TerminalSession } from '../shared/types'
import { afterSend, uncertainDelivery } from '../shared/quick'
import { chatRows } from '../shared/chat-rows'
import type { ChatEdit, ChatSnapshot, ChatView, Editor, QuickMessage, RequestAnswer } from '../shared/quick'
import { AgentRequest } from './AgentRequest'
import { Icon } from './icons'

const { quick } = window.munni

// Tabs unmount the chat. Keep each window's reading position separate, including
// a top of zero when the conversation didn't need a scrollbar yet.
type ReadingPosition = { top: number; anchor?: { key: string; offset: number } }
const positions = new Map<string, ReadingPosition>()

export function rememberPosition(token: string, el: HTMLElement) {
  if (!el.clientHeight) return
  const position: ReadingPosition = { top: el.scrollTop }
  // Older messages can drop out of the bounded history while the tab is away.
  const top = el.getBoundingClientRect().top
  const column = el.querySelector('.chat-column')
  for (const item of column?.children ?? []) {
    const key = item.getAttribute('data-chat-item')
    if (!key) continue
    const rect = item.getBoundingClientRect()
    if (rect.bottom <= top) continue
    position.anchor = { key, offset: rect.top - top }
    break
  }
  positions.delete(token)
  positions.set(token, position)
  if (positions.size > 128) positions.delete(positions.keys().next().value!)
}

export function restorePosition(positionKey: string, el: HTMLElement, pendingKey?: string) {
  // The first submit can render before the provider assigns its conversation
  // reference. Consume that token's position once, even if a saved one wins.
  if (pendingKey && pendingKey !== positionKey) {
    const pending = positions.get(pendingKey)
    positions.delete(pendingKey)
    if (pending && !positions.has(positionKey)) positions.set(positionKey, pending)
  }
  const saved = positions.get(positionKey)
  const anchor = saved?.anchor
  const item = anchor && el.querySelector(`[data-chat-item="${CSS.escape(anchor.key)}"]`)
  el.scrollTop = item
    ? el.scrollTop + item.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset
    : saved?.top ?? el.scrollHeight
  rememberPosition(positionKey, el)
}

function itemKey(message: QuickMessage) {
  return message.turnId ? [message.turnId, message.itemId].join('/') : undefined
}

const Answer = memo(function Answer({ message, name }: { message: QuickMessage; name: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="answer-block" data-chat-item={itemKey(message)}>
      <div className="answer-by">
        <Icon name="terminal" size={14} />
        {name}
        {message.logs && (
          <details>
            <summary>작업 기록</summary>
            {message.logs.join(' · ')}
          </details>
        )}
      </div>
      <article className="quick-answer" data-confirmed={message.confirmed}>
        <Markdown
          skipHtml
          remarkPlugins={[remarkGfm]}
          components={{
            img: () => null,
            a: ({ children }) => <span>{children}</span>,
          }}
        >
          {message.text}
        </Markdown>
      </article>
      <button
        className="chat-copy"
        onClick={() =>
          void navigator.clipboard
            .writeText(message.text)
            .then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1200)
            })
            .catch(() => {})
        }
      >
        {copied ? '복사했어요' : '답변 복사'}
      </button>
    </div>
  )
})

export function ChatRows({ rows, label, active, act }: {
  rows: ReturnType<typeof chatRows>['rows']
  label: string
  active: boolean
  act: (ref: string, answer?: RequestAnswer) => Promise<void>
}) {
  return rows.map((row, index) => {
    if (row.kind === 'completed') return (
      <div className="chat-completion" key={'done/' + row.key} data-chat-item={'done/' + row.key}>
        <div className="answer-by"><Icon name="check" size={14} />{row.name} · 작업 완료</div>
        {row.title}
      </div>
    )
    if (row.kind === 'answered') return (
      <div className="chat-answered" key={'answered/' + row.key} data-chat-item={'question/' + row.key}>
        <div className="answer-by"><Icon name="check" size={14} />{row.own ? label : row.name} · 답변 완료</div>
        {row.titles.map((title, i) => <p key={i}>{title}</p>)}
      </div>
    )
    if ('card' in row) return <AgentRequest key={row.kind + '/' + row.key} card={row.card}
      active={active} respond={answer => act(row.key, answer)} reveal={() => void act(row.key)} />
    const { message } = row
    const key = itemKey(message)
    return message.role === 'user' ? (
      <div className="quick-user" key={key ?? index} data-chat-item={key}>
        {message.text}
      </div>
    ) : (
      <Answer key={key ?? index} message={message} name={label} />
    )
  })
}

const status = {
  ready: '',
  starting: '에이전트 연결 중',
  running: '작업 중',
  waiting: '승인 또는 입력 대기 중',
  unavailable: '터미널 연결과 미전송 입력을 확인해 주세요.',
  done: '작업 완료',
  error: '작업이 중단됐어요.',
}

export function ChatStatus({ chat, rows, session, reveal }: {
  chat?: ChatSnapshot
  rows: ReturnType<typeof chatRows>['rows']
  session: TerminalSession
  reveal: () => void
}) {
  const state = chat?.state ?? 'starting'
  const covered = state === 'waiting' && chat?.requests?.some(r => r.own && r.blocking)
  const blocked = (state === 'waiting' && !covered) || state === 'unavailable' || chat?.historyError || chat?.deliveryUncertain
  // An answered worker question can precede its next turn. Keep the main
  // turn's status off worker rows, even between the reply and turn/started.
  const last = rows.at(-1)
  const hideDone = state === 'done' && (chat?.workerRunning || !!chat?.requests?.length ||
    last?.kind === 'completed' || (last?.kind === 'answered' && !last.own))
  if (!blocked && (!status[state] || covered || hideDone)) return null
  return <div role="status" className={'quick-status ' + state}>
    {chat?.deliveryUncertain
      ? '전송을 확인하지 못했어요. 다시 보내기 전에 터미널을 확인해 주세요.'
      : chat?.historyError ? 'Codex 이력을 불러오지 못했어요.'
      : state === 'done' && session.taskId && !rows.length && !/^\d+$/.test(session.name)
        ? session.name + ' · 작업 완료' : status[state]}
    {blocked && (
      <button type="button" onClick={reveal}>
        {quick.isWindow ? '본창 열기' : '터미널 열기'} <Icon name="expand" size={14} />
      </button>
    )}
  </div>
}

// A new active pane registers synchronously before the old pane's cleanup.
// Switching modes or moving a split must not generate a transient departure.
let registered: ChatView | undefined
export function QuickChat({
  discussionLink,
  session,
  tabId,
  focus,
  reveal,
  active = true,
  terminal = false,
  frame,
  refreshFrame,
}: {
  discussionLink?: ReactNode
  session: TerminalSession
  tabId: string
  focus: number
  reveal: () => void
  active?: boolean
  terminal?: boolean
  frame?: { bottom: boolean; version?: string }
  refreshFrame?: (version: string) => void
}) {
  const { id: sessionId, paneId, agentState, agent } = session
  const view = useMemo<ChatView>(
    () => ({ sessionId, paneId, tabId, mode: terminal ? 'terminal' : 'chat' }),
    [sessionId, paneId, tabId, terminal]
  )
  const [chat, setChat] = useState<ChatSnapshot>()
  const current = useRef<ChatSnapshot | undefined>(undefined)
  const [sendError, setSendError] = useState('')
  const [requestError, setRequestError] = useState('')
  const [stopRequested, setStopRequested] = useState<number>()
  const [error, setError] = useState('')
  const [undo, setUndo] = useState<Editor>()
  const [note, setNote] = useState(false)
  const [refresh, reload] = useState(0)
  const [settingsClosed, recheckPresentation] = useState(0)
  const [focused, setFocused] = useState(document.hasFocus())
  const input = useRef<HTMLTextAreaElement>(null)
  const history = useRef<HTMLDivElement>(null)
  const showSent = useRef(false)
  const followActivity = useRef(false)
  const composing = useRef(false)
  const accepting = useRef(false)
  const busy = useRef(false)
  const mirror = useRef<HTMLDivElement>(null)
  function update(next?: ChatSnapshot) {
    const prev = current.current
    const log = history.current
    if (log && prev && next && prev.conversation === next.conversation &&
        (prev.activity?.length !== next.activity?.length || prev.requests?.length !== next.requests?.length ||
          prev.workerRunning !== next.workerRunning)) {
      followActivity.current = log.scrollHeight - log.clientHeight - log.scrollTop <= 4
    }
    if (next?.state !== 'running' || next.conversation !== current.current?.conversation) setStopRequested(undefined)
    current.current = next
    setChat(next)
  }

  useLayoutEffect(() => {
    if (!active) return
    registered = view
    void quick.view(view)
    const enter = () => {
      setFocused(true)
      void quick.view(view)
      reload((n) => n + 1)
    }
    const leave = () => setFocused(false)
    // Changing prediction settings revokes the previous presentation. Closing
    // a dialog need not move focus or change the answer's intersection.
    const closed = (event: Event) => {
      if (event.target instanceof HTMLDialogElement && event.target.matches('.settings-dialog'))
        recheckPresentation(n => n + 1)
    }
    window.addEventListener('focus', enter)
    window.addEventListener('blur', leave)
    document.addEventListener('close', closed, true)
    setFocused(document.hasFocus())
    return () => {
      window.removeEventListener('focus', enter)
      window.removeEventListener('blur', leave)
      document.removeEventListener('close', closed, true)
      registered = undefined
      queueMicrotask(() => {
        if (!registered) void quick.view()
      })
    }
  }, [active, view])
  useEffect(() => {
    if (!active && terminal) return
    let disposed = false,
      seq = 0,
      timer = 0
    async function read(recover = false) {
      const n = ++seq
      clearTimeout(timer)
      try {
        const snapshot = await quick.read(view, recover)
        if (disposed || seq !== n) return
        setError('')
        if (!snapshot.pending && !snapshot.unsentText)
          setSendError(error => error === uncertainDelivery ? '' : error)
        const prev = current.current
        if (prev?.conversation !== snapshot.conversation) {
          setUndo(undefined)
          setRequestError('')
        } else if (prev.editor.revision > snapshot.editor.revision && prev.lease === snapshot.lease) return
        else if (prev.lease !== snapshot.lease || prev.editor.revision !== snapshot.editor.revision) {
          // An undo from this window must not replace a newer draft from the other window.
          setUndo(undefined)
        }
        update(snapshot)
        if (['starting', 'unavailable', 'running', 'waiting'].includes(snapshot.state)) {
          timer = window.setTimeout(() => void read(), snapshot.state === 'starting' ? 400 : 2000)
        }
      } catch {
        if (!disposed && n === seq) {
          if (current.current)
            update({ ...current.current, state: 'unavailable', requests: undefined, activity: undefined,
              lease: undefined, complete: undefined })
          setError('대화 연결을 확인할 수 없어요. 터미널에서 다시 연결해 주세요.')
        }
      }
    }
    const unsubscribe = quick.onChanged((id) => {
      if (id === sessionId) void read()
    })
    void read(true)
    return () => {
      disposed = true
      clearTimeout(timer)
      unsubscribe()
    }
  }, [view, active, agentState, agent, session.taskId, refresh, focus])

  const version = chat?.complete?.version
  const token = chat?.conversation
  const pendingKey = token && sessionId + '/pending/' + token
  const positionKey = chat?.conversationRef ? sessionId + '/' + chat.conversationRef : pendingKey
  useEffect(() => {
    if (terminal && active && version) refreshFrame?.(version)
  }, [version, active, terminal, refreshFrame])
  useEffect(() => {
    if (!active || !focused || !token || !version || agentState === 'error') return
    let raf = 0
    function present() {
      if (document.hasFocus() && document.visibilityState === 'visible' && !document.querySelector('dialog[open]')) {
        void quick.presented(view, token!, version!)
      }
    }
    if (terminal) {
      if (frame?.version === version && frame.bottom && chat?.terminalConfirmed) {
        raf = requestAnimationFrame(() => {
          raf = requestAnimationFrame(present)
        })
      }
      return () => cancelAnimationFrame(raf)
    }
    const answer = history.current?.querySelectorAll<HTMLElement>('.quick-answer[data-confirmed=true]')
    const el = answer?.[answer.length - 1]
    if (!el || !el.innerText.trim()) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting && e.intersectionRect.height > 0)) present()
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [
    terminal,
    frame?.version,
    frame?.bottom,
    active,
    focused,
    settingsClosed,
    token,
    version,
    agentState,
    view,
    chat?.terminalConfirmed,
  ])

  const editor = chat?.editor
  const text = editor?.text ?? ''
  const editable = active && focused && chat?.lease !== undefined
  const ready = chat && ['ready', 'done', 'error'].includes(chat.state)
  // The IME's current syllable is already visible text. Guard Enter during
  // composition, but let a pointer click commit the syllable and send it.
  const canSend = editable && ready && !chat?.pending && !!text.trim()
  const canSteer = editable && chat?.steerVersion !== undefined && !chat.pending && !!text.trim()
  const running = chat?.state === 'running' || (ready && chat?.pending)
  const stopping = stopRequested !== undefined && (chat?.stopVersion === undefined || stopRequested === chat.stopVersion)
  const canStop = editable && chat?.stopVersion !== undefined && !stopping
  const suggestion = chat?.suggestion
  const ghost =
    !suggestion?.reference &&
    editable &&
    ready &&
    !editor?.composing &&
    editor?.end === text.length &&
    editor.start === editor.end
      ? suggestion?.text
      : undefined
  const label = agent === 'claude' ? 'Claude Code' : 'Codex'
  useLayoutEffect(() => {
    if (active && !terminal) input.current?.focus()
  }, [focus, active, terminal, token])
  useLayoutEffect(() => {
    const el = input.current
    if (!el || !editor || composing.current) return
    el.style.height = 'auto'
    el.style.height = Math.max(el.scrollHeight, mirror.current?.scrollHeight ?? 0) + 'px'
    if (el.selectionStart !== editor.start || el.selectionEnd !== editor.end)
      el.setSelectionRange(editor.start, editor.end)
  }, [editor, terminal, ghost])
  const { rows } = useMemo(() => chatRows(chat ?? { messages: [] }),
    [chat?.messages, chat?.activity, chat?.requests])
  const hasHistory = !!(chat?.messages.length || chat?.pendingText || (rows.length && chat?.state !== 'starting'))
  useLayoutEffect(() => {
    const el = history.current
    if (!el || !positionKey || !hasHistory) return
    restorePosition(positionKey, el, pendingKey)
  }, [positionKey, pendingKey, terminal, hasHistory])
  const requestKeys = rows.flatMap(row => 'card' in row ? [row.key] : []).join(',')
  const [offscreen, setOffscreen] = useState<HTMLElement>()
  useLayoutEffect(() => {
    const root = history.current
    setOffscreen(undefined)
    if (!root || !requestKeys) return
    const requests = [...root.querySelectorAll<HTMLElement>('.agent-request')]
    const hidden = new Set<HTMLElement>()
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) hidden.delete(entry.target as HTMLElement)
        else hidden.add(entry.target as HTMLElement)
      }
      setOffscreen(requests.find(item => hidden.has(item)))
    }, { root })
    for (const item of requests) observer.observe(item)
    return () => observer.disconnect()
  }, [requestKeys, positionKey, terminal])
  useLayoutEffect(() => {
    if (!showSent.current && !followActivity.current) return
    const follow = followActivity.current
    followActivity.current = false
    showSent.current = false
    const el = history.current
    if (el && (follow || chat?.pendingText)) el.scrollTop = el.scrollHeight
  }, [chat])
  function request(c: ChatSnapshot): ChatEdit {
    return { ...view, editor: c.editor, conversation: c.conversation, lease: c.lease! }
  }
  useEffect(() => {
    if (editable && chat && (ghost || suggestion?.reference))
      void quick.edit({ ...request(chat), action: 'shown' }).catch(() => {})
  }, [ghost, suggestion?.reference, editable, token])
  function change(patch: Partial<Editor>, action?: ChatEdit['action']) {
    const c = current.current
    if (!c || c.lease === undefined) return
    const next = { ...c.editor, ...patch }
    if (!action && Object.keys(patch).every((k) => next[k as keyof Editor] === c.editor[k as keyof Editor])) return
    const keep = patch.memo !== undefined
    if (!keep) {
      setUndo(undefined)
      setSendError('')
    }
    update({
      ...c,
      editor: { ...next, revision: c.editor.revision + 1 },
      unsentText: action === 'restore' ? undefined : c.unsentText,
      suggestion: keep ? c.suggestion : undefined,
      previous:
        action || !next.text
          ? undefined
          : c.suggestion && !keep
            ? (c.suggestion.reference ? '' : c.editor.text) + c.suggestion.text
            : c.previous,
    })
    void quick.edit({ ...request(c), editor: next, action }).catch(() => {
      current.current = undefined
      reload((n) => n + 1)
    })
  }
  function sync(el: HTMLTextAreaElement) {
    change(
      { text: el.value, start: el.selectionStart, end: el.selectionEnd, composing: composing.current },
      accepting.current ? 'accept' : undefined
    )
  }
  useEffect(() => {
    const el = input.current
    if (!editable || terminal || !el) return
    function selection() {
      if (el && document.activeElement === el && !composing.current && current.current?.editor.text === el.value)
        sync(el)
    }
    // Chromium can emit selectionchange without a React select event for a
    // programmatic selection or a drag ending outside the textarea.
    el.addEventListener('selectionchange', selection)
    return () => el.removeEventListener('selectionchange', selection)
  }, [terminal, editable, token])
  function accept() {
    if (!ghost || !editor || composing.current || text.length + ghost.length > 32000) return
    const next = text + ghost
    input.current?.focus()
    accepting.current = true
    // Let Chromium own the undo boundary, including Edit > Undo on macOS.
    try {
      if (!document.execCommand('insertText', false, ghost)) {
        change({ text: next, start: next.length, end: next.length }, 'accept')
      }
      setUndo(editor)
    } finally {
      accepting.current = false
    }
  }
  async function stop() {
    const c = current.current
    if (!canStop || c?.stopVersion === undefined || busy.current ||
        c.stopVersion !== chat?.stopVersion || c.conversation !== chat.conversation) return
    busy.current = true
    setStopRequested(c.stopVersion)
    setSendError('')
    try {
      await quick.stop(request(c), c.stopVersion)
      input.current?.focus()
    } catch (reason) {
      setStopRequested(undefined)
      setSendError(String(reason).split('Error: ').at(-1) || '작업을 정지하지 못했어요.')
    } finally {
      busy.current = false
      reload((n) => n + 1)
    }
  }
  async function submit(hide: boolean, steerVersion?: number) {
    const c = current.current
    if (!c || busy.current || composing.current || c.conversation !== chat?.conversation) return
    if (steerVersion === undefined ? !canSend : !canSteer || c.steerVersion !== steerVersion) return
    busy.current = true
    setSendError('')
    setUndo(undefined)
    showSent.current = true
    const optimistic = {
      ...c, editor: afterSend(c.editor), pending: true, pendingText: c.editor.text,
      complete: undefined, suggestion: undefined, previous: undefined,
    }
    update(optimistic)
    try {
      await quick.send({ ...request(c), steerVersion })
      if (hide && quick.isWindow) window.close()
      else input.current?.focus()
    } catch (reason) {
      // Validation can fail before main advances the editor revision.
      const message = String(reason).split('Error: ').at(-1)
      if (current.current === optimistic && message !== uncertainDelivery) update(c)
      setSendError(message || '메시지를 보내지 못했어요.')
    } finally {
      busy.current = false
      reload((n) => n + 1)
    }
  }

  async function act(ref: string, answer?: RequestAnswer) {
    if (!active || !token || current.current?.conversation !== token ||
        !current.current.requests?.some(card => card.ref === ref)) return
    const target = { sessionId, paneId, tabId, conversation: token, ref }
    setRequestError('')
    try {
      if (answer) await quick.respond({ ...target, answer })
      else {
        await quick.requestPane(target)
        if (quick.isWindow) window.close()
      }
    } catch (reason) {
      if (current.current?.conversation === token)
        setRequestError(String(reason).split('Error: ').at(-1) || '원래 터미널을 확인해 주세요.')
    } finally {
      reload(n => n + 1)
    }
  }

  if (terminal) return null
  return (
    <section className="quick-chat" data-pane-id={paneId}>
      <div
        className="quick-history"
        role="log"
        aria-label="대화"
        ref={history}
        onScroll={(event) => {
          if (positionKey && hasHistory) rememberPosition(positionKey, event.currentTarget)
        }}
      >
        <div className="chat-column">
          <ChatRows rows={rows} label={label} active={active} act={act} />
          {chat?.pendingText && <div className="quick-user pending">{chat.pendingText}</div>}
          <ChatStatus chat={chat} rows={rows} session={session} reveal={reveal} />
          {discussionLink}
        </div>
      </div>
      {offscreen && <button type="button" className="chat-request-jump" onClick={() =>
        offscreen.scrollIntoView({ block: 'start' })}>
        {offscreen.classList.contains('chat-question') ? '답변할 질문 보기' : '대기 중인 요청 보기'}
      </button>}
      {requestError && <p className="quick-error" role="alert">{requestError}
        <button type="button" onClick={() => setRequestError('')}>닫기</button>
      </p>}
      {(error || sendError) && (
        <p className="quick-error" role="alert">
          {error || sendError}
        </p>
      )}
      <div className="chat-dock">
        {chat?.unsentText && (
          <details className="chat-previous">
            <summary>전송을 확인하지 못한 메시지</summary>
            {chat.unsentText}
            <button disabled={!editable || !!text || !!editor?.composing} onClick={() => {
              const original = chat.unsentText!
              change({ text: original, start: original.length, end: original.length }, 'restore')
              input.current?.focus()
            }}>입력창에 복원</button>
          </details>
        )}
        {!note && !editor?.memo && suggestion && <div className="chat-intent">{suggestion.intent}</div>}
        {(note || editor?.memo) && (
          <input
            className="chat-note"
            aria-label="복귀 메모"
            placeholder="돌아와서 기억할 내용"
            maxLength={500}
            readOnly={!editable}
            value={editor?.memo ?? ''}
            onChange={(e) => change({ memo: e.target.value })}
          />
        )}
        {chat?.previous && (
          <details className="chat-previous">
            <summary>이전 제안</summary>
            {chat.previous}
            <button onClick={() => change({}, 'delete')}>삭제</button>
          </details>
        )}
        {suggestion?.reference && (
          <div className="chat-previous">
            참고 제안 · {suggestion.text} <button onClick={() => change({}, 'dismiss')}>무시</button>
          </div>
        )}
        <div className="quick-composer">
          <div className="chat-editor">
            {ghost && (
              <div ref={mirror} className="chat-ghost" aria-hidden>
                <span>{text}</span>
                {ghost}
              </div>
            )}
            <textarea
              ref={input}
              aria-label="메시지"
              placeholder={ghost ? '' : label + '에게 메시지 보내기'}
              rows={1}
              autoComplete="off"
              spellCheck={false}
              maxLength={32000}
              value={text}
              readOnly={!editable}
              onCompositionStart={() => {
                composing.current = true
                change({ composing: true })
              }}
              onCompositionEnd={(event) => {
                composing.current = false
                sync(event.currentTarget)
              }}
              onBlur={(event) => {
                if (!composing.current) return
                composing.current = false
                sync(event.currentTarget)
              }}
              onScroll={(e) => {
                if (mirror.current) mirror.current.scrollTop = e.currentTarget.scrollTop
              }}
              onSelect={(event) => {
                if (editable && !composing.current && current.current?.editor.text === event.currentTarget.value)
                  sync(event.currentTarget)
              }}
              onChange={(event) => sync(event.currentTarget)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229 || composing.current) return
                if (undo && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
                  event.preventDefault()
                  change({ text: undo.text, start: undo.start, end: undo.end })
                  return
                }
                if (ghost && !event.shiftKey && ['Tab', 'Escape'].includes(event.key)) {
                  event.preventDefault()
                  event.stopPropagation()
                  if (event.key === 'Tab') accept()
                  else change({}, 'dismiss')
                } else if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  if (!event.repeat) void submit(event.metaKey || event.ctrlKey)
                }
              }}
            />
          </div>
          {running ? (
            <button key="stop" type="button" disabled={!canStop} title="작업 정지 (Ctrl+C)" aria-label="정지"
              onClick={(event) => { if (event.detail < 2) void stop() }}>
              <span className="chat-stop" aria-hidden="true" />
            </button>
          ) : (
            <button key="send" type="button" disabled={!canSend} title="전송" aria-label="전송" onClick={(event) => {
              if (event.detail >= 2) return
              if (composing.current) input.current?.blur()
              void submit(false)
            }}>
              <Icon name="send" size={19} />
            </button>
          )}
        </div>
        <div className="chat-hints">
          {chat?.steerVersion !== undefined ? (
            <button type="button" disabled={!canSteer} onClick={event => {
              if (event.detail < 2) void submit(false, chat.steerVersion)
            }}>추가 지시 보내기</button>
          ) : ghost ? (
            <>
              <button onClick={accept} title={suggestion?.intent}>
                Tab 수락
              </button>
              <button onClick={() => change({}, 'dismiss')}>Esc 무시</button>
            </>
          ) : undo ? (
            <button onClick={() => change({ text: undo.text, start: undo.start, end: undo.end })}>수락 취소</button>
          ) : (
            <button onClick={() => setNote(!note)}>{note ? '메모 닫기' : '복귀 메모'}</button>
          )}
          <span>{stopping ? '정지 요청 중' : chat?.pending ? '제출 확인 중' : 'Shift + Enter 줄바꿈'}</span>
        </div>
      </div>
    </section>
  )
}
