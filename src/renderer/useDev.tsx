import { useCallback, useEffect, useRef, useState } from 'react'
import type { Work } from '../shared/work'
import { devBlocker, unpassedTests, type DevInput, type DevStatus } from '../shared/dev'
import type { TerminalSession } from '../shared/types'
import { DevPanel } from './DevPanel'
import type { usePlan } from './useWork'

type View = { key: string; status?: DevStatus; pending?: DevInput['action'] | 'fix'; error?: string; sent?: string }

function devSetup(source: ReturnType<typeof usePlan>, connected: boolean) {
  if (!connected) return { label: '연결 끊김', content: <p>터미널 서버에 다시 연결해 주세요.</p> }
  if (source?.error) return { label: '조회 실패', content: <p role="alert">구현 계획을 불러오지 못했어요. {source.error}</p> }
  const plan = source?.plan
  if (plan === undefined) return { label: '불러오는 중', content: <p role="status">구현 계획을 불러오는 중이에요.</p> }
  if (plan?.devBuild?.state === 'manual') return { label: '실행 방법 안내', content: <>
    <p>자동 빌드할 Dockerfile이 없어요. 메인 에이전트가 저장소별 실행과 배포 방법을 안내해요.</p>
    <p>{plan.devBuild.manual.join(', ')}</p>
  </> }
  if (plan?.groups?.some(g => g.repository && g.worktree) && plan.status === 'draft') {
    return { label: '대상 확정 대기', content: <>
      <p>계획대로 구현을 누르면 수정할 저장소에서 Dockerfile을 찾아 빌드 대상을 확정해요.</p>
      <p>통합과 테스트가 끝나면 자동으로 빌드해요. 컨테이너는 배포 실행을 눌러야 교체돼요.</p>
      <p>Dockerfile이 없는 저장소는 메인 에이전트가 실행 방법을 안내해요.</p>
    </> }
  }
  const content = <>
    <p>{plan ? '이 계획에는 아직 Dev 배포 대상이 지정되지 않았어요.' : '먼저 메인 에이전트와 구현 계획을 작성해 주세요.'}</p>
    <h4 className="plan-kicker">구현 계획의 dev 항목</h4>
    <ul>
      <li>Docker Compose 프로젝트 이름과 Compose 파일의 절대 경로</li>
      <li>배포할 서비스 이름과 각 서비스의 최종 통합 worktree 경로</li>
      <li>배포 후 직접 확인할 시나리오 (선택)</li>
    </ul>
    <h4 className="plan-kicker">설정 방법</h4>
    {plan && !plan.groups
      ? <p>그룹이 없는 계획은 작업을 완료한 뒤 munni plan dev-link 명령으로 연결할 수 있어요.</p>
      : <p>메인 에이전트에게 위 정보를 계획에 추가해 달라고 요청해 주세요.</p>}
  </>
  return { label: plan ? '설정 필요' : '계획 필요', content }
}

export function useDev(source: ReturnType<typeof usePlan>, selected: boolean, connected: boolean, sessions: TerminalSession[], work?: Work) {
  const plan = source?.plan
  const [view, setView] = useState<View>()
  const [recipient, setRecipient] = useState('')
  const generation = useRef(0)
  const deployments = useRef(new Map<string, Promise<DevStatus>>())
  const key = plan?.dev ? JSON.stringify([plan.taskId, plan.id, plan.revision, plan.dev, plan.devBuild?.state]) : ''
  const current = view?.key === key ? view : undefined
  const run = useCallback(async (input: DevInput, fix?: { sessionId: string; body: string }) => {
    const id = ++generation.current
    // Reopening the node should follow the same deployment, not replace it with an inspection.
    const active = deployments.current.get(key)
    const pending = active ? 'deploy' : fix ? 'fix' : input.action
    setView(v => ({ key, status: v?.key === key ? v.status : undefined, pending }))
    try {
      if (fix && !active) {
        const { taskId, planId, revision } = input
        await window.munni.plans.devFix({ taskId, planId, revision, ...fix })
        if (id === generation.current) setView(v => ({ key, status: v?.status, sent: '메인에게 수정 요청을 전달했어요.' }))
      } else {
        const result = active ?? window.munni.plans.dev(input)
        if (pending === 'deploy' && !active) deployments.current.set(key, result)
        const status = await result
        if (id === generation.current) setView({ key, status })
      }
    } catch (error) {
      if (id === generation.current) setView(v => ({ key, status: v?.status,
        error: String(error).replace(/^Error: Error invoking remote method '[^']+': Error: /, '') }))
    } finally {
      if (pending === 'deploy' && !active) deployments.current.delete(key)
    }
  }, [key])
  const blocker = plan?.dev && work ? devBlocker(plan, work) : undefined
  const building = plan?.devBuild?.state === 'building'
  const waiting = plan?.devBuild?.state === 'waiting'
  const ready = connected && selected && !!plan?.dev && !blocker && !building && !waiting
  useEffect(() => {
    if (ready) void run({ taskId: plan.taskId, planId: plan.id, revision: plan.revision, action: 'inspect' })
  }, [ready, run, plan?.taskId, plan?.id, plan?.revision])
  if (!plan?.dev) {
    const { label, content } = devSetup(source, connected)
    return { label, panel: selected && <div className="plan-content">
      <h3>Dev 환경 배포 및 테스트</h3>
      {content}
    </div> }
  }
  const main = sessions.filter(s => s.agent && s.processStatus === 'running' && s.taskId === plan.taskId)
  const agent = main.length === 1 ? main[0] : main.find(s => s.id === recipient)
  const deploying = current?.pending === 'deploy'
  const warnings = work && unpassedTests(plan, work)
  const buildLabel = plan.devBuild && {
    waiting: warnings?.length ? '테스트 통과 대기' : '자동 빌드 대기', building: '빌드 중', ready: '빌드 완료',
    failed: '빌드 실패', manual: '실행 방법 안내',
  }[plan.devBuild.state]
  const label = blocker?.split(' · ')[0] ?? (building || waiting ? buildLabel : deploying ? '배포 중'
    : current?.pending ? '처리 중' : current?.error ? '확인 필요' : current?.status?.label ?? buildLabel)
  const panel = selected && <div className="plan-content">
    <h3>Dev 환경 배포 및 테스트</h3>
    {!!plan.devBuild?.manual.length && <p>메인 에이전트가 실행 방법을 안내할 저장소 · {plan.devBuild.manual.join(', ')}</p>}
    {!ready ? <>
      <p className="reason">{connected ? blocker ?? buildLabel : '터미널 서버에 다시 연결해 주세요.'}</p>
      {waiting && !blocker && <>
        <p>{plan.devBuild?.message ?? '모든 작업을 통합하고 테스트가 통과하면 자동으로 빌드해요.'}</p>
        {warnings?.map(test => <p key={test.id}>{test.label}</p>)}
      </>}
      <h4 className="plan-kicker">{plan.devBuild?.buildOnly ? 'Docker 이미지 빌드' : plan.dev.project}</h4>
      {plan.dev.services.map(s => <p key={s.name}>{s.name} · {s.worktree}</p>)}
      {!!plan.dev.scenarios.length && <h4 className="plan-kicker">수동 시나리오</h4>}
      {plan.dev.scenarios.map((scenario, i) => <p key={i}>{i + 1}. {scenario}</p>)}
    </> : <>
      {main.length > 1 && <label>수정 요청 대상 <select value={agent?.id ?? ''} onChange={e => setRecipient(e.target.value)}>
        <option value="">메인 에이전트 선택</option>
        {main.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select></label>}
      {current?.sent && <p role="status">{current.sent}</p>}
      <DevPanel plan={plan} status={current?.status} busy={!!current?.pending} deploying={deploying} run={run} error={current?.error}
        testWarnings={warnings}
        requestFix={body => {
          if (!agent) return setView({ ...current, key, error: '수정 요청을 받을 메인 에이전트를 연결하거나 선택해 주세요.' })
          void run({ taskId: plan.taskId, planId: plan.id, revision: plan.revision, action: 'inspect' }, { sessionId: agent.id, body })
        }} />
    </>}
  </div>
  return { label, panel }
}
