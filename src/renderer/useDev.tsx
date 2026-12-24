import { useCallback, useEffect, useRef, useState } from 'react'
import type { Work } from '../shared/work'
import { devBlocker, type DevInput, type DevStatus } from '../shared/dev'
import type { Plan } from '../shared/plan'
import type { TerminalSession } from '../shared/types'
import { DevPanel } from './DevPanel'

type View = { key: string; status?: DevStatus; busy?: boolean; error?: string; sent?: string }

export function useDev(plan: Plan | null | undefined, selected: boolean, connected: boolean, sessions: TerminalSession[], work?: Work) {
  const [view, setView] = useState<View>()
  const [recipient, setRecipient] = useState('')
  const generation = useRef(0)
  const key = plan?.dev ? JSON.stringify([plan.taskId, plan.id, plan.revision, plan.dev]) : ''
  const current = view?.key === key ? view : undefined
  const run = useCallback(async (input: DevInput, fix?: { sessionId: string; body: string }) => {
    const id = ++generation.current
    setView(v => ({ key, status: v?.key === key ? v.status : undefined, busy: true }))
    try {
      if (fix) {
        const { taskId, planId, revision } = input
        await window.munni.plans.devFix({ taskId, planId, revision, ...fix })
        if (id === generation.current) setView(v => ({ key, status: v?.status, sent: '메인에게 수정 요청을 전달했어요.' }))
      } else {
        const status = await window.munni.plans.dev(input)
        if (id === generation.current) setView({ key, status })
      }
    } catch (error) {
      if (id === generation.current) setView(v => ({ key, status: v?.status,
        error: String(error).replace(/^Error: Error invoking remote method '[^']+': Error: /, '') }))
    }
  }, [key])
  const blocker = plan?.dev && work ? devBlocker(plan, work) : undefined
  const ready = connected && selected && plan?.status === 'confirmed' && !!plan.dev && !blocker
  useEffect(() => {
    if (ready) void run({ taskId: plan.taskId, planId: plan.id, revision: plan.revision, action: 'inspect' })
  }, [ready, run, plan?.taskId, plan?.id, plan?.revision])
  if (!plan?.dev) return {}
  const main = sessions.filter(s => s.agent && s.processStatus === 'running' && s.taskId === plan.taskId)
  const agent = main.length === 1 ? main[0] : main.find(s => s.id === recipient)
  const label = blocker?.split(' · ')[0] ?? (current?.busy ? '처리 중' : current?.error ? '확인 필요' : current?.status?.label)
  const panel = selected && <div className="plan-content">
    <h3>Dev 환경 배포 및 테스트</h3>
    {!ready ? <>
      <p className="reason">{connected ? blocker ?? '계획을 확정하면 서비스 변경을 확인할 수 있어요.' : '터미널 서버에 다시 연결해 주세요.'}</p>
      <h4 className="plan-kicker">{plan.dev.project}</h4>
      {plan.dev.services.map(s => <p key={s.name}>{s.name} · {s.worktree}</p>)}
      {!!plan.dev.scenarios.length && <h4 className="plan-kicker">수동 시나리오</h4>}
      {plan.dev.scenarios.map((scenario, i) => <p key={i}>{i + 1}. {scenario}</p>)}
    </> : <>
      {main.length > 1 && <label>수정 요청 대상 <select value={agent?.id ?? ''} onChange={e => setRecipient(e.target.value)}>
        <option value="">메인 에이전트 선택</option>
        {main.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select></label>}
      {current?.sent && <p role="status">{current.sent}</p>}
      <DevPanel plan={plan} status={current?.status} busy={!!current?.busy} run={run} error={current?.error}
        requestFix={body => {
          if (!agent) return setView({ ...current, key, error: '수정 요청을 받을 메인 에이전트를 연결하거나 선택해 주세요.' })
          void run({ taskId: plan.taskId, planId: plan.id, revision: plan.revision, action: 'inspect' }, { sessionId: agent.id, body })
        }} />
    </>}
  </div>
  return { label, panel }
}
