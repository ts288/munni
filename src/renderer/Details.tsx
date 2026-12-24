import { useLayoutEffect, useState, type ReactNode } from 'react'
import type { Plan, PlanGroup } from '../shared/plan'
import { planSections, type PlanSection } from '../shared/plan-sections'
import { groupPlan, phasePlan } from './plan-tree'
import { assignedPlan, sessionsFor, type Check, type WorkNode, type Work } from '../shared/work'
import type { TerminalSession } from '../shared/types'
import { ContextPanel, Entry, EvidenceView, Stamp } from './Activity'
import { GitPanel, useWorktree, WorktreeSummary } from './GitPanel'
import { TestCriteria } from './TestCriteria'
import { PlanPanel } from './PlanPanel'
import { usePlanReview } from './PlanReview'
import { loadPreference, savePreference } from './workspace'
import { usePlan } from './useWork'
import { Icon, IconButton } from './icons'

const details = ['Context', 'Plan', 'Tests', 'Git'] as const
type Detail = typeof details[number]
const resultLabels = { passed: 'Passed', failed: 'Failed', skipped: 'Skipped', not_run: 'Not run', stale: 'Retest' }

export function Tests({ work, plan, node, integration, sessions = [], open }: {
  work: Work; plan: Plan; node: WorkNode; integration: boolean; sessions: TerminalSession[]; open: (id: string) => void
}) {
  const main = sessions.filter(s => s.processStatus === 'running' && s.taskId === work.rootId && s.agent)
  const review = usePlanReview(plan, main, open)
  const scenarios = new Map(plan.tests.map(test => [test.id, test]))
  const checks = work.checks.filter(c => c.planTaskId === plan.taskId && scenarios.has(c.id) && (integration
    ? c.level === 'integration' : (node.id === plan.taskId || c.taskId === node.id)))
  const header = <>
    {review.toolbar}
    {review.unplacedDraft(checks.map(c => scenarios.get(c.id)!))}
  </>
  if (!checks.length) return <>{header}<p className="sidebar-empty">No planned tests.</p></>
  const byTest = new Map(checks.map(check => [check.id, check]))
  const groups = planSections(plan, work.nodes, node.id).map(section => ({
    key: section.id, title: 'Unit · ' + section.title,
    checks: section.tests.map(t => byTest.get(t.id)).filter((c): c is Check => c?.level === 'unit'),
  }))
  groups.push({ key: 'integration', title: 'Integration', checks: checks.filter(c => c.level === 'integration') })
  return <section aria-label="Test results" className="test-results">
    {header}
    <div className="plan-kicker">{checks.filter(c => c.status === 'passed').length} / {checks.length} passed</div>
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

export function StageSummary({ work, node, plan, integration, phase }: {
  work: Work; node: WorkNode; plan?: Plan | null; integration: boolean; phase?: PlanSection
}) {
  const steps = plan?.phases?.length ? plan.phases : plan?.prs.flatMap(pr =>
    pr.commits.map(c => ({ title: c.message, status: c.status }))) ?? []
  const pending = steps.filter(p => p.status !== 'completed')
  const active = pending.find(p => p.status === 'in_progress') ?? pending.find(p => p.status === 'blocked')
  const checks = work.checks.filter(c => c.planTaskId === plan?.taskId && plan.tests.some(t => t.id === c.id) &&
    (integration ? c.level === 'integration' : node.id === plan.taskId || c.taskId === node.id))
  const failed = checks.find(c => c.status === 'failed' || c.status === 'stale')
  const unchecked = checks.find(c => c.status === 'not_run' || c.status === 'skipped')
  const upcoming = pending.find(p => p.status === 'pending')
  let current = '작업 논의'
  let next = '메인 에이전트와 대화'
  if (!plan && node.planRevision) {
    current = '계획 불러오는 중'
    next = 'Plan 탭 확인'
  } else if (plan && integration) {
    current = '통합 테스트'
    next = unchecked ? unchecked.name + ' 실행' : plan.dev ? 'Dev 환경 배포 및 테스트' : '통합 테스트 결과 확인'
  } else if (plan && phase?.status === 'pending') {
    current = '하위 에이전트 배정 대기'
    next = plan.status === 'draft' ? '구현 계획 검토' : '하위 에이전트 배정'
  } else if (plan && !phase && !active && plan.status === 'draft') {
    current = '계획 초안'
    next = '구현 계획 검토'
  } else if (plan) {
    if (active) current = active.title
    else if (pending.length) current = '진행 대기'
    else if (steps.length || node.status === 'completed') current = '작업 결과 검토'
    else current = node.worker?.stage ?? node.title
    next = (!phase && node.next) || (active?.status === 'blocked' ? '중단 원인 확인' : upcoming?.title) ||
      (unchecked ? unchecked.name + ' 실행' : '작업 결과 확인')
  }
  if (failed) next = failed.name + (failed.status === 'stale' ? ' 재검증' : ' 실패 확인')
  return <dl className="stage-summary">
    <div><dt>현재 단계</dt><dd title={current}>{current}</dd></div>
    <div><dt>다음 행동</dt><dd title={next}>{next}</dd></div>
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
  work?: Work
  node?: WorkNode
  integration: boolean
  sessions: TerminalSession[]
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

export function DetailSidebar({ collapse, centered, ...props }: Props) {
  return <aside className="sidebar detail-sidebar" aria-label="Task details">
    {!centered && <div className="section-bar">
      <h2 className="region-heading">{props.devPanel ? 'Dev' : props.integration ? 'integration' : props.tree ? 'node' : 'task'}</h2>
      <IconButton icon="right" label="Hide right sidebar" aria-expanded={true} onClick={collapse} />
    </div>}
    {props.devPanel || <DetailContent centered={centered} {...props} />}
  </aside>
}

function DetailContent({ work, node, integration, sessions, activeSession, connected, tree, open, preference,
  workspaceId, visible = true, picker, treePlan, phase, group, planNavigation, centered }: Omit<Props, 'collapse'>) {
  const treeChild = tree && !integration && !!(group || phase || (node && node.id !== work?.rootId))
  const initial: Detail = integration ? 'Tests' : node?.worker || phase ? 'Plan' : 'Context'
  const gitKey = 'gitOpen.' + workspaceId
  const [detail, setDetail] = useState<Detail>(() => {
    if (treeChild) return 'Plan'
    // Keep Git visible when jumping between agents in the same workspace.
    const saved = loadPreference<Detail>(preference, initial)
    if (integration || phase) return saved
    if (loadPreference(gitKey, saved === 'Git')) return 'Git'
    return saved === 'Git' ? initial : saved
  })
  function select(name: Detail) {
    setDetail(name)
    if (!integration && !phase && !group) savePreference(gitKey, name === 'Git')
    if (name !== 'Git' || integration || phase) savePreference(preference, name)
  }
  const [own, setOwn] = useState(false)
  // Surface moves the mounted sidebar into Panel. Only reset on entry, so a
  // manual tab change survives plan updates and an open Plan keeps its scroll.
  useLayoutEffect(() => {
    if (centered && treeChild) {
      setDetail('Plan')
      setOwn(false)
    }
  }, [centered, treeChild])
  const ownPlan = node?.hasOwnPlan && node.id !== node.planTaskId
  const planId = integration || own ? node?.id : node?.planTaskId
  const localPlan = usePlan(tree && planId === work?.rootId ? undefined : planId, connected)
  const source = tree && planId === work?.rootId ? treePlan : localPlan
  const plan = source?.plan && node && (group ? groupPlan(source.plan, group) : phase ? phasePlan(source.plan, phase) : assignedPlan(source.plan, node.id))
  const terminals = node ? sessionsFor(node.id, sessions) : []
  const live = terminals.filter(s => s.processStatus === 'running')
  const session = activeSession?.processStatus === 'running' && activeSession.taskId === node?.id
    ? activeSession : live.find(s => s.agent) ?? live[0]
  const unlinked = !!session && !session.taskId && !node
  const git = useWorktree(node, session, visible && connected && !phase && !group && detail === 'Git')
  const summary = phase?.summary || node?.worker?.role || node?.goal || node?.description
  const controls = <>
    {phase && detail !== 'Plan' && <p className="reason">{phase.title}</p>}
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
    {node && work && <StageSummary node={node} work={work} plan={plan} integration={integration} phase={phase} />}
    {(!picker || unlinked) && <nav aria-label={unlinked ? 'Terminal details' : 'Task detail views'} className="detail-nav">
      {details.filter(name => !unlinked || name === 'Context' || name === 'Git').map(name =>
        <button type="button" key={name} aria-pressed={detail === name} onClick={() => select(name)}>
          {unlinked && name === 'Context' ? 'Tasks' : name}
        </button>)}
    </nav>}
    {connected && detail === 'Git' && (node || unlinked) ?
      <GitPanel git={git} plannedOnly={!!phase || !!group} node={node} work={work} plan={plan || undefined} error={source?.error}
        loading={!!node && source?.plan === undefined}>
        {!phase && !group && <WorktreeSummary view={git.view} task={node?.effectiveWorkingDirectory} initialCwd={session?.initialCwd} />}
        {controls}
      </GitPanel> :
      picker ? <div className="task-recovery">{picker}</div> :
      !connected && tree && node ? <div className="plan-content">
        <strong>{phase?.title ?? node.title}</strong>
        {summary && summary !== (phase?.title ?? node.title) && <p>{summary}</p>}
        <p className="reason">마지막으로 확인한 내용이에요. 터미널 서버에 다시 연결하면 전체 계획을 볼 수 있어요.</p>
      </div> :
      !connected || !work || !node ? <p className="sidebar-empty">{connected
        ? 'Link a Task to this terminal to view details.' : 'Waiting for the terminal server…'}</p> :
      <div className="plan-content" key={detail}>
        {controls}
        {detail === 'Context' ? <ContextPanel plan={plan || undefined} node={node} work={work} sessions={sessions} open={open} /> :
          source?.error ? <p role="alert">{source.error}</p> :
          source?.plan === undefined ? <p className="sidebar-empty">Loading plan…</p> :
          !plan ? <p className="sidebar-empty">{detail === 'Tests' ? 'No planned tests.' : 'No plan for this task yet.'}</p> :
          detail === 'Tests' ? <Tests key={plan.id} node={node} work={work} plan={plan} integration={integration} sessions={sessions} open={open} /> : <>
            <PlanPanel key={plan.id} focused={!!phase} group={group} taskId={node.id} plan={plan} work={work} sessions={sessions} open={open} />
            {work.events.filter(e => e.taskId === node.id && e.kind === 'deviation').reverse().map(e =>
              <Entry key={e.seq} event={e} work={work} sessions={sessions} open={open} />)}
            {treeChild && planNavigation && <PlanNavigation {...planNavigation} />}
          </>}
      </div>}
  </>
}
