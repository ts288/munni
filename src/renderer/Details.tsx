import { workStage } from '../shared/context-recovery'
import { useState, type ReactNode } from 'react'
import type { Plan, PlanGroup } from '../shared/plan'
import { planSections, type PlanSection } from '../shared/plan-sections'
import { groupPlan, phasePlan, treeProgress } from './plan-tree'
import { assignedPlan, sessionsFor, type Check, type WorkNode, type Work } from '../shared/work'
import type { TerminalSession } from '../shared/types'
import { ContextPanel, Entry, EvidenceView, Stamp } from './Activity'
import { GitPanel, useWorktree, WorktreeSummary } from './GitPanel'
import { TestCriteria } from './TestCriteria'
import { PlanPanel } from './PlanPanel'
import { usePlanReview } from './PlanReview'
import { loadPreference, savePreference } from './workspace'
import { usePlan } from './useWork'
import { progressSteps, selectedChecks } from './resume'
import { Icon, IconButton } from './icons'

const details = ['Context', 'Plan', 'Tests', 'Git'] as const
type Detail = typeof details[number]
const resultLabels = { passed: 'Passed', failed: 'Failed', skipped: 'Skipped', not_run: 'Not run', stale: 'Retest' }

export function Tests({ work, plan, node, integration, sessions = [], open, failedOnly = false }: {
  failedOnly?: boolean
  work: Work; plan: Plan; node: WorkNode; integration: boolean; sessions: TerminalSession[]; open: (id: string) => void
}) {
  const main = sessions.filter(s => s.processStatus === 'running' && s.taskId === work.rootId && s.agent)
  const review = usePlanReview(plan, main, open)
  const scenarios = new Map(plan.tests.map(test => [test.id, test]))
  const [failures, setFailures] = useState(failedOnly)
  const results = selectedChecks(work, plan, node, integration)
  const checks = failures ? results.filter(c => c.status === 'failed') : results
  const header = <>
    {review.toolbar}
    {(failures || results.some(c => c.status === 'failed')) && <button type="button" className="text-action"
      aria-pressed={failures} onClick={() => setFailures(!failures)}>{failures ? '전체 테스트 보기' : '실패한 테스트만 보기'}</button>}
    {review.unplacedDraft(checks.map(c => scenarios.get(c.id)!))}
  </>
  if (!checks.length) return <>{header}<p className="sidebar-empty">{failures ? '실패한 테스트가 없어요.' : 'No planned tests.'}</p></>
  const byTest = new Map(checks.map(check => [check.id, check]))
  const groups = planSections(plan, work.nodes, node.id).map(section => ({
    key: section.id, title: 'Unit · ' + section.title,
    checks: section.tests.map(t => byTest.get(t.id)).filter((c): c is Check => c?.level === 'unit'),
  }))
  groups.push({ key: 'integration', title: 'Integration', checks: checks.filter(c => c.level === 'integration') })
  return <section aria-label="Test results" className="test-results">
    {header}
    <div className="plan-kicker">{results.filter(c => c.status === 'passed').length} / {results.length} passed</div>
    {groups.filter(group => group.checks.length).map(group => <div key={group.key} className="test-group">
      <h3>{group.title}</h3>
      {group.checks.map(check => {
        const test = scenarios.get(check.id)
        if (!test) return null
        const event = check.last
        const history = work.events.filter(e => e.run?.planTaskId === plan.taskId && e.run.testId === test.id && e.seq !== event?.seq).reverse()
        return review.testRow(test, <details className="check-detail">
          <summary><span className={'check-status ' + check.status}>{resultLabels[check.status]}</span> {check.name}
            {event?.run?.source === 'reported' && <small> · reported</small>}
            <span className="test-purpose">{test.purpose}</span>
          </summary>
          <TestCriteria view="results" test={test} prs={plan.prs} directory={node.effectiveWorkingDirectory} />
          {event?.run && <div className="run-result">
            <Stamp at={event.at} />
            <p>Rev. {event.run.revision} · {event.run.source === 'command' ? 'Exit ' + event.run.exitCode : 'Agent report'}</p>
            {check.status === 'stale' && <p className="next">Previous result · {event.run.status}</p>}
            {event.run.command && <pre>{event.run.command.map(arg => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(' ')}</pre>}
            <code>{event.run.cwd}</code>
            {event.reason && <p>{event.reason}</p>}
            <EvidenceView key={event.seq} event={event} />
          </div>}
          {!!history.length && <details><summary>Previous runs · {history.length}</summary>{history.map(e =>
            <article key={e.seq}>{e.run?.status} · <Stamp at={e.at} /><EvidenceView event={e} /></article>)}</details>}
        </details>)
      })}
    </div>)}
  </section>
}

export function StageSummary({ work, node, plan, fullPlan = plan, integration, phase, showFailures }: {
  work: Work; node: WorkNode; plan?: Plan | null; integration: boolean; phase?: PlanSection
  fullPlan?: Plan | null
  showFailures?: () => void
}) {
  const steps = plan ? progressSteps(work, plan, node) : []
  const pending = steps.filter(p => p.status !== 'completed')
  const active = pending.find(p => p.status === 'in_progress') ?? pending.find(p => p.status === 'blocked')
  const checks = plan ? selectedChecks(work, plan, node, integration) : []
  const failed = checks.filter(c => c.status === 'failed')
  const stale = checks.filter(c => c.status === 'stale')
  const unchecked = checks.find(c => c.status === 'not_run' || c.status === 'skipped')
  const upcoming = pending.find(p => p.status === 'pending')
  const waiting = node.waitingFor?.map(id => work.nodes.find(n => n.id === id)?.title).filter(Boolean)
  const delivered = node.implementation && node.implementation.planId === plan?.id
  let inspectFailures = false
  let current = '작업 논의'
  let next = '메인 에이전트와 대화'
  if (!plan && node.planRevision) {
    current = '계획 불러오는 중'
    next = 'Plan 탭 확인'
  } else if (plan && !integration && phase?.status === 'pending' && phase.taskId === plan.taskId && !delivered) {
    current = '하위 에이전트 배정 대기'
    next = plan.status === 'draft' ? '구현 계획 검토' : '하위 에이전트 배정'
  } else if (plan && plan.status === 'draft') {
    current = delivered ? '구현 요청 전달됨' : '계획 초안'
    next = delivered ? '메인 에이전트의 계획 확정 대기' : '구현 계획 검토'
  } else if (plan && fullPlan && workStage(work, fullPlan) === 'confirmed') {
    current = '계획 확정'
    next = '구현 요청 대기'
  } else if (plan && !integration && waiting?.length) {
    current = '선행 작업 대기'
    next = waiting.join(', ') + ' 완료 후 시작'
  } else if (plan) {
    const complete = fullPlan?.taskId && fullPlan.status ? workStage(work,fullPlan) === 'done' : steps.length ? !pending.length : node.status === 'completed'
    if (integration || (complete && checks.length && (failed.length || stale.length || unchecked))) {
      inspectFailures = failed.length > 0
      current = checks.every(c => c.level === 'integration') ? '통합 테스트' : '테스트 검증'
      next = failed.length ? '실패 ' + failed.length + '건 확인' : stale.length ? '재검증 ' + stale.length + '건' :
        unchecked ? unchecked.name + ' 실행' : plan.dev ? 'Dev 배포 대상 검토' : '테스트 결과 확인'
    } else if (complete) {
      current = node.status === 'completed' ? '작업 완료' : '구현 완료'
      next = plan.dev ? 'Dev 배포 대상 검토' : '변경 사항 검토'
    } else {
      current = active?.title ?? (pending.length ? '진행 대기' : node.worker?.stage ?? node.title)
      next = active?.status === 'blocked' || node.status === 'blocked' ? '중단 원인 확인' :
        upcoming?.title || node.lastUpdate?.next || '작업 결과 확인'
    }
  }
  return <dl className="stage-summary">
    <div><dt>현재 단계</dt><dd title={current}>{current}</dd></div>
    <div><dt>다음 행동</dt><dd title={next}>{inspectFailures && showFailures
      ? <button type="button" className="text-action" onClick={showFailures}>{next}</button> : next}</dd></div>
  </dl>
}

interface PlanNavigationProps {
  order: string[]
  index: number
  inspect: (id: string) => void
}

function PlanNavigation({ order, index, inspect }: PlanNavigationProps) {
  const previous = order[index - 1], next = order[index + 1]
  return <nav className="plan-navigation" aria-label="작업 계획 이동">
    <button type="button" aria-label="이전 작업 계획 보기" disabled={!previous}
      onClick={() => inspect(previous)}>이전</button>
    <span>{`${index + 1}/${order.length}`}</span>
    <button type="button" aria-label="다음 작업 계획 보기" disabled={!next}
      onClick={() => inspect(next)}>다음</button>
  </nav>
}

interface Props {
  showPanel?: () => void
  expandDiscussion?: (id: string) => void
  attention?: ReactNode
  openDev?: () => void
  work?: Work
  node?: WorkNode
  integration: boolean
  sessions: TerminalSession[]
  workspaceSessions?: TerminalSession[]
  activeSession?: TerminalSession
  workspaceId?: string
  visible?: boolean
  connected: boolean
  tree: boolean
  open: (sessionId: string) => void
  preference: string
  collapse: () => void
  centered?: boolean
  group?: PlanGroup
  devPanel?: ReactNode
  treePlan?: ReturnType<typeof usePlan>
  phase?: PlanSection
  planNavigation?: PlanNavigationProps
  picker?: ReactNode
}

export function DetailSidebar({ collapse, centered, showPanel, ...props }: Props) {
  const planningHeader = !centered && !props.tree && !props.integration && !props.devPanel &&
    !!props.work?.discussion && props.work.rootId === props.node?.id &&
    !props.node.planRevision && !props.treePlan?.plan
  return <aside className="sidebar detail-sidebar" aria-label="Task details">
    {!centered && <div className={planningHeader ? 'section-bar discussion-bar' : 'section-bar'}>
      <h2 className="region-heading">{planningHeader ? 'Context' : props.devPanel ? 'Dev' : props.integration ? 'integration' : props.tree ? 'node' : 'task'}</h2>
      {planningHeader && showPanel && <IconButton icon="expand" label="패널로 보기" onClick={showPanel} />}
      <IconButton icon="right" label="Hide right sidebar" aria-expanded={true} onClick={collapse} />
    </div>}
    {props.attention}
    {props.devPanel || <DetailContent planningHeader={planningHeader} centered={centered} {...props} />}
  </aside>
}

function DetailContent({ planningHeader, expandDiscussion, work, node, integration, sessions, workspaceSessions = sessions, activeSession, connected, tree, open, preference, openDev,
  workspaceId, visible = true, picker, treePlan, phase, group, planNavigation }: Omit<Props, 'collapse' | 'showPanel'> & { planningHeader: boolean }) {
  const treeChild = tree && !integration && !!(group || phase || (node && node.id !== work?.rootId))
  const initial: Detail = integration ? 'Tests' : node?.worker || phase ? 'Plan' : 'Context'
  const gitKey = 'gitOpen.' + workspaceId
  const [savedDetail, setDetail] = useState<Detail>(() => {
    if (treeChild) return 'Plan'
    // Keep Git visible when jumping between agents in the same workspace.
    const saved = loadPreference<Detail>(preference, initial)
    if (integration || phase) return saved
    if (loadPreference(gitKey, saved === 'Git')) return 'Git'
    return saved === 'Git' ? initial : saved
  })
  const [failedOnly, setFailedOnly] = useState(false)
  function select(name: Detail, failures = false) {
    setFailedOnly(failures)
    setDetail(name)
    if (!integration && !phase && !group) savePreference(gitKey, name === 'Git')
    if (name !== 'Git' || integration || phase) savePreference(preference, name)
  }
  const [own, setOwn] = useState(false)
  const ownPlan = node?.hasOwnPlan && node.id !== node.planTaskId
  const planId = integration || own ? node?.id : node?.planTaskId
  const sharedPlan = planId === work?.rootId
  const localPlan = usePlan(sharedPlan ? undefined : planId, connected)
  const source = sharedPlan ? treePlan : localPlan
  // A saved tab in this workspace only applies once this task has a plan.
  const contextOnly = !node || (!node.planRevision && !source?.plan)
  const detail = contextOnly ? 'Context' : savedDetail
  const plan = source?.plan && node && (group ? groupPlan(source.plan, group) : phase ? phasePlan(source.plan, phase) : assignedPlan(source.plan, node.id))
  const progress = work && connected ? treeProgress(work, workspaceSessions, source?.plan) : work
  const terminals = node ? sessionsFor(node.id, workspaceSessions) : []
  const live = terminals.filter(s => s.processStatus === 'running')
  const session = activeSession?.processStatus === 'running' && activeSession.taskId === node?.id
    ? activeSession : live.find(s => s.agent) ?? live[0]
  const git = useWorktree(node, session, visible && connected && !phase && !group && detail === 'Git')
  const summary = phase?.summary || node?.worker?.role || node?.goal || node?.description
  const controls = <>
    {phase && detail !== 'Plan' && detail !== 'Context' && <p className="reason">{phase.title}</p>}
    {tree && node && !integration && !phase && !group && <div className="node-terminals">
      {terminals.map(session => <button type="button" className="text-action" key={session.id} onClick={() => open(session.id)}>
        <Icon name="terminal" />{session.name}{session.processStatus === 'exited' && ' · exited'}
      </button>)}
      {!terminals.length && <span>No session linked</span>}
    </div>}
    {ownPlan && !integration && detail !== 'Context' && <nav className="context-filter" aria-label="Plan source">
      <button aria-pressed={!own} onClick={() => setOwn(false)}>Assignment</button>
      <button aria-pressed={own} onClick={() => setOwn(true)}>Own plan</button>
    </nav>}
  </>
  return <>
    {node && progress && work && !contextOnly && <StageSummary node={node} work={work} plan={plan} fullPlan={source?.plan} integration={integration} phase={phase}
      showFailures={detail === 'Tests' ? undefined : () => select('Tests', true)} />}
    {(!planningHeader || !contextOnly) && <nav aria-label={picker || !node ? 'Terminal details' : 'Task detail views'} className="detail-nav">
      {details.filter(name => !contextOnly || name === 'Context').map(name =>
        <button type="button" key={name} aria-pressed={detail === name} onClick={() => select(name)}>
          {name}
        </button>)}
    </nav>}
    {connected && detail === 'Git' && node ?
      <GitPanel git={git} plannedOnly={!!phase || !!group} node={node} work={work} plan={plan || undefined} error={source?.error}
        loading={!!node && source?.plan === undefined}>
        {!phase && !group && <WorktreeSummary view={git.view} task={node?.effectiveWorkingDirectory} initialCwd={session?.initialCwd} />}
        {controls}
      </GitPanel> :
      picker ? <div className="task-recovery plan-content">
        <div className="plan-summary">
          <h3>아직 연결된 작업이 없어요</h3>
          <p>에이전트에게 “Munni에 계획 구체화해 줘”라고 요청하면 목표와 논의 흐름이 여기에 표시돼요.</p>
        </div>
        <details><summary>저장된 작업 열기 또는 연결하기</summary>{picker}</details>
      </div> :
      !connected && tree && node ? <div className="plan-content">
        <strong>{phase?.title ?? node.title}</strong>
        {summary && summary !== (phase?.title ?? node.title) && <p>{summary}</p>}
        <p className="reason">마지막으로 확인한 내용이에요. 터미널 서버에 다시 연결하면 전체 계획을 볼 수 있어요.</p>
      </div> :
      !connected || !work || !node ? <p className="sidebar-empty">{connected
        ? 'Link a Task to this terminal to view details.' : 'Waiting for the terminal server…'}</p> :
      <div className="plan-content" key={detail}>
        {detail !== 'Context' && controls}
        {detail === 'Context' ? <>
          <ContextPanel expandDiscussion={expandDiscussion} key={[workspaceId,node.id,session?.id,session?.conversationRef,phase?.id,group?.id].join('/')}
            fullPlan={source?.plan ?? undefined} selected={session} original={work}
            plan={plan || undefined} node={node} work={progress ?? work} sessions={workspaceSessions} open={open}
            workspaceId={workspaceId} integration={integration} scopeTitle={phase?.title ?? group?.title}
            scopeSummary={phase?.summary ?? group?.summary}
            tests={failed => select('Tests', failed)} git={() => select('Git')} dev={node.id === work.rootId && !group && !phase ? openDev : undefined} />
          {controls}
        </> :
          source?.error ? <p role="alert">{source.error}</p> :
          source?.plan === undefined ? <p className="sidebar-empty">Loading plan…</p> :
          !plan ? <p className="sidebar-empty">{detail === 'Tests' ? 'No planned tests.' : 'No plan for this task yet.'}</p> :
          detail === 'Tests' ? <Tests key={plan.id} failedOnly={failedOnly} node={node} work={work} plan={plan} integration={integration} sessions={sessions} open={open} /> : <>
            <PlanPanel key={plan.id} focused={!!phase} group={group} taskId={node.id} plan={plan} work={work} sessions={sessions} open={open} />
            {work.events.filter(e => e.taskId === node.id && e.kind === 'deviation').reverse().map(e =>
              <Entry key={e.seq} event={e} work={work} sessions={sessions} open={open} />)}
            {treeChild && planNavigation && <PlanNavigation {...planNavigation} />}
          </>}
      </div>}
  </>
}
