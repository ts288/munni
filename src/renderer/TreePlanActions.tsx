import { useState } from 'react'
import type { Plan, PlanTarget } from '../shared/plan'
import type { TerminalSession } from '../shared/types'
import { Icon } from './icons'
import { deliverFeedback, type treeFeedback } from './plan-feedback'

type Action = 'revise' | 'implement'

export function TreePlanActions({ plan, feedback, sessions, connected, completed, open, delivered }: {
  plan: Plan; feedback: ReturnType<typeof treeFeedback>; sessions: TerminalSession[]
  delivered?: (target: PlanTarget) => void
  connected: boolean; completed: boolean; open: (id: string) => void
}) {
  const [recipient, setRecipient] = useState('')
  const [pending, setPending] = useState<Action>()
  const [confirm, setConfirm] = useState(false)
  const [sent, setSent] = useState<{ label: string; id: string }>()
  const [error, setError] = useState('')
  const main = sessions.filter(s => s.taskId === plan.taskId && s.agent && s.processStatus === 'running')
  const agent = main.length === 1 ? main[0] : main.find(s => s.id === recipient)
  const unavailable = !main.length ? '메인 작업에 연결된 Codex 또는 Claude가 필요해요.' :
    agent?.agentState === 'running' ? '메인 에이전트가 작업 중이에요.' :
      agent?.agentState === 'waiting' ? '메인 터미널의 질문에 먼저 답해 주세요.' : ''
  const disabled = !connected || !agent || !!unavailable || !!pending || feedback.busy
  const remaining = !!feedback.count || feedback.draft
  const confirming = !completed && confirm && remaining

  async function send(action: Action) {
    if (disabled || !agent || (action === 'implement' && completed)) return
    setSent(undefined)
    setError('')
    if (action === 'implement' && remaining && !confirm) {
      setConfirm(true)
      return
    }
    setConfirm(false)
    setPending(action)
    try {
      if (action === 'revise') {
        await deliverFeedback(feedback.batch.map(b => ({ ...b, sessionId: agent.id })), true)
      } else {
        const target = { taskId: plan.taskId, planId: plan.id, revision: plan.revision, sessionId: agent.id }
        await window.munni.plans.implement(target)
        delivered?.(target)
      }
      setSent({ label: action === 'revise' ? '계획 수정 요청 전달됨' : '구현 요청 전달됨', id: agent.id })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setError(msg.includes('Unknown terminal server method')
        ? '현재 서버가 이 요청을 지원하지 않아요. 작업을 마친 후 터미널 서버를 업데이트해 주세요.'
        : msg.replace(/^Error invoking remote method '[^']+': Error: /, ''))
    } finally {
      setPending(undefined)
    }
  }

  return <div className="tree-plan-actions">
    <div className="tree-action-row" role="group" aria-label="메인 에이전트에게 요청">
      <span title="계획 버전">Rev. {plan.revision} · {plan.status === 'draft' ? '초안' : '확정'}{completed && ' · 구현 완료'}</span>
      {main.length > 1 && <select aria-label="메인 에이전트" value={agent?.id ?? ''} disabled={!!pending}
        onChange={e => { setRecipient(e.target.value); setConfirm(false) }}>
        <option value="">메인 터미널 선택</option>
        {main.map(s => <option key={s.id} value={s.id}>{s.agent} · {s.name} · {s.paneId.slice(0, 6)}</option>)}
      </select>}
      <button type="button" className={feedback.count ? 'preferred' : ''}
        disabled={disabled || !feedback.count || feedback.draft} onClick={() => void send('revise')}
        title="저장한 의견을 모아서 계획 수정만 요청합니다">
        <Icon name="context" />{pending === 'revise' ? '전달 중…' : '의견 반영 요청'}
        {!!feedback.count && <b>{feedback.count}</b>}
      </button>
      {confirming && <button type="button" onClick={() => setConfirm(false)}>취소</button>}
      <button type="button" className={completed || (remaining && !confirm) ? '' : 'preferred'} disabled={disabled || completed}
        title={completed ? '이미 구현이 완료된 계획이에요.' : '현재 버전을 승인하고 구현을 요청합니다. 통합과 테스트 통과 후 Docker 이미지를 자동 빌드합니다. 배포는 직접 실행합니다.'} onClick={() => void send('implement')}>
        <Icon name="play" />{pending === 'implement' ? '전달 중…' :
          confirming ? '의견 제외하고 구현' : '계획대로 구현'}
      </button>
    </div>
    {error ? <p role="alert">{error}</p> : confirming ?
      <p role="status">미전달 의견은 남겨두고 현재 계획대로 구현할까요?</p> :
      sent && <p role="status">{sent.label}
        <button type="button" className="text-action" onClick={() => open(sent.id)}>메인 터미널 열기</button>
      </p>}
    {unavailable && !sent ? <p>{unavailable}</p> : feedback.draft ? <p>작성 중인 의견을 추가하거나 취소하면 수정 요청을 보낼 수 있어요.</p> :
      feedback.stale && <p>이전 버전의 의견이 포함돼 있어요. 보내기 전에 Plan에서 인용문을 확인해 주세요.</p>}
  </div>
}
