import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { AgentRequestCard, RequestAnswer, RequestDecision } from '../shared/quick'
import { Icon } from './icons'

// Only suppress a live waiting row while its card is visible in this window.
// A Task question is independent and stays in the sidebar until resolved.
const visible = new Map<string, string>()
const listeners = new Set<() => void>()
let panes = new Set<string>()
function refresh() {
  panes = new Set(visible.values())
  for (const listener of listeners) listener()
}
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
const snapshot = () => panes
export function useRequestPanes() {
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

const titles = {
  command: '명령 실행', file: '파일 변경', permissions: '추가 권한', confirmation: 'MCP 확인',
  questions: '질문', async: '질문', terminal: '터미널 확인 필요',
}
function label(kind: AgentRequestCard['kind'], decision: RequestDecision) {
  if (decision === 'cancel') return '취소'
  if (decision === 'decline') return '거절'
  if (kind === 'permissions') return '이번 턴만 허용'
  if (kind === 'confirmation') return '확인'
  return '한 번 허용'
}

export function AgentRequest({ card, active, respond, reveal }: {
  card: AgentRequestCard
  active: boolean
  respond: (answer: RequestAnswer) => Promise<void>
  reveal: () => void
}) {
  const id = useId()
  const [selected, select] = useState<Record<number, number>>({})
  const [input, edit] = useState<Record<number, string>>({})
  const [sending, setSending] = useState(false)
  const busy = useRef(false)
  const pending = sending || card.sending
  const answers = card.questions?.map(({ options }, i) =>
    selected[i] === -1 ? input[i] ?? '' : options[selected[i]]?.label ?? '')
  const valid = answers?.every(value => value.trim()) && answers.join('').length <= 32000

  useEffect(() => {
    if (!active) return
    visible.set(id, card.paneId)
    refresh()
    return () => {
      visible.delete(id)
      refresh()
    }
  }, [id, active, card.paneId])

  async function send(answer: RequestAnswer) {
    if (!active || pending || busy.current) return
    busy.current = true
    setSending(true)
    try {
      await respond(answer)
    } finally {
      busy.current = false
      setSending(false)
    }
  }

  const question = !!card.questions?.length
  // Approval handles are only for responding. Anchor the row by its origin and time.
  const anchor = question ? 'question/' + card.ref :
    card.at === undefined ? undefined : 'approval/' + card.paneId + '/' + card.at
  return <section className={question ? 'agent-request chat-question' : 'agent-request chat-approval'}
    data-chat-item={anchor} aria-labelledby={id} aria-busy={!!pending}>
    <div className="agent-request-heading">
      <Icon name="terminal" size={14} />
      <span>{question ? (card.own ? 'Codex' : card.name) : card.name + ' 에이전트에서 요청'}</span>
      <h3 id={id}>{titles[card.kind]}</h3>
      {!card.blocking && card.kind !== 'async' && <span>작업 계속 중</span>}
      <button type="button" onClick={reveal} disabled={!active}>
        {card.own ? '터미널 열기' : '작업자 탭 열기'} <Icon name="expand" size={13} />
      </button>
    </div>
    {card.kind === 'terminal' && <p>이 요청은 원래 터미널에서 처리해 주세요.</p>}
    {card.details.map((detail, i) => card.kind === 'command' && i === 0
      ? <pre key={i} dir="ltr">{detail}</pre> : <p key={i}>{detail}</p>)}
    {card.questions?.map(({ title, options, free }, i) =>
      <fieldset key={i} disabled={!active || pending}>
        <legend>{title}</legend>
        {options.map(({ label, description }, index) => <label key={index}>
          <input type="radio" name={id + '-' + i} checked={selected[i] === index}
            onChange={() => select({ ...selected, [i]: index })} />
          <span>{label}{description && <small>{description}</small>}</span>
        </label>)}
        {free && <>
          {!!options.length && <label>
            <input type="radio" name={id + '-' + i} checked={selected[i] === -1}
              onChange={() => select({ ...selected, [i]: -1 })} />
            직접 입력
          </label>}
          <textarea aria-label={title + ' 직접 입력'} rows={2} autoComplete="off" spellCheck={false}
            placeholder="답변 입력" maxLength={32000} value={input[i] ?? ''}
            onFocus={() => select({ ...selected, [i]: -1 })}
            onChange={e => {
              edit({ ...input, [i]: e.target.value })
              select({ ...selected, [i]: -1 })
            }} />
        </>}
      </fieldset>)}
    {card.kind !== 'terminal' && <div className="agent-request-actions">
      {card.decisions?.map(decision => <button type="button" key={decision} data-decision={decision}
        disabled={!active || pending} onClick={event => {
          if (event.detail < 2) void send({ decision })
        }}>{label(card.kind, decision)}</button>)}
      {answers && <button type="button" data-decision="answer" disabled={!active || pending || !valid}
        onClick={event => { if (event.detail < 2) void send({ answers }) }}>답변 보내기</button>}
      {pending && <span role="status">응답 전송 중</span>}
    </div>}
  </section>
}
