import { useEffect, useState } from 'react'
import type { PlanSection } from '../shared/plan-sections'
import type { Plan, PlanTarget } from '../shared/plan'
import type { TaskStatus, TerminalTab } from '../shared/types'
import { containsPane } from '../shared/layout'
import { workStage } from '../shared/context-recovery'
import { WorkerGroup, WorkerNode } from './WorkerNode'
import type { WorkNode } from '../shared/work'
import { attention, implementationComplete, nextAction, sessionsFor, testLevel } from '../shared/work'
import { Entry, type WorkProps } from './Activity'
import { Icon, IconButton } from './icons'
import { TreePlanActions } from './TreePlanActions'
import { useTreeFeedback } from './plan-feedback'
import { TreeLinks } from './TreeLinks'
import { executionRows, memberState, stepState, treeEdges, treeProgress, treeWaiting, workspaceProgress, type RepositoryColumn, type Step } from './plan-tree'
import { TreeCanvas } from './TreeCanvas'
import { loadPreference, savePreference, sessionState } from './workspace'

type TreeProps = WorkProps & {
  selected: string
  inspect: (id: string) => void
  connected: boolean
  reconnect: (taskId?: string, paneId?: string) => void
  reconnecting: boolean
  resumableTasks?: string[]
  tabId: string
  workspace?: TerminalTab
  planned?: PlanSection[]
  plan?: Plan | null
  delivered?: (target: PlanTarget) => void
  devStatus?: string
  viewPlan: (id: string) => void
}

type Props = TreeProps & {
  feedback: ReturnType<typeof useTreeFeedback>
  waiting: Map<string, string>
  expanded: string[]
  toggle: (id: string) => void
}

function nodeFeedback({ selected, feedback }: Props, id: string, members: string[] = []) {
  const ids = [id, ...members]
  const unsent = ids.reduce((n, key) => n + (feedback.counts.get(key) ?? 0), 0)
  const waiting = ids.reduce((n, key) => n + (feedback.waiting.get(key) ?? 0), 0)
  const changed = ids.reduce((n, key) => n + (feedback.unread.get(key)?.length ?? 0), 0)
  const state = unsent || waiting ? ' has-feedback' : changed ? ' has-revision' : ''
  return {
    style: (selected === id ? ' current' : '') + state,
    badge: <>
      {!!unsent && <span className="node-feedback" title="미전달 의견">
        <Icon name="context" size={13} />의견 {unsent}개
      </span>}
      {!!waiting && <span className="node-feedback" title="전달한 의견 중 수정 대기">수정 대기 {waiting}개</span>}
      {!!changed && <span className="node-feedback revised" title="의견을 남긴 부분이 변경됐어요">
        <Icon name="check" size={13} />변경 {changed}개
      </span>}
    </>,
  }
}

function CardTitle({ title, parent }: { title: string; parent?: string }) {
  return title === parent ? <span className="sr-only">{title}</span> : <strong>{title}</strong>
}

type TreeStatus = TaskStatus | 'waiting'
const statusLabels = { pending: '대기', in_progress: '진행 중', completed: '완료', blocked: '진행 불가', waiting: '개입 필요' }

function ProgressMark({ status }: { status: TreeStatus }) {
  return status === 'completed' ? <Icon name="check" size={14} /> : <i aria-hidden="true" />
}

function NodeState({ status, label }: { status: TreeStatus; label?: string }) {
  return <span className={'node-state progress-' + status}>
    <ProgressMark status={status} />{label ?? statusLabels[status]}
  </span>
}

function PlannedCard({ section, props, deps, merge, parent }: {
  section: PlanSection; props: Props; deps: string; merge?: boolean; parent?: string
}) {
  const feedback = nodeFeedback(props, section.id)
  const checks = props.work.checks.filter(c => c.planTaskId === props.work.rootId && c.level === 'unit' &&
    section.tests.some(t => t.id === c.id))
  return <WorkerNode id={section.id} viewPlan={props.viewPlan}
    className={'tree-node planned-node' + feedback.style + ' progress-' + section.status}>
    <button type="button" className="tree-main"
      aria-pressed={props.selected === section.id} onClick={() => props.inspect(section.id)}>
      <span className="node-label">
        <span>{merge ? '병합' : '하위 에이전트'}</span>
        {feedback.badge}
        <NodeState status={section.status} />
      </span>
      <CardTitle title={section.title} parent={parent} />
      {section.summary && <span className="node-info latest" title={section.summary}>{section.summary}</span>}
      {deps && <span className="step-requires">{deps}</span>}
      <span className="node-footer">
        <span><Icon name="terminal" size={13} />{section.status === 'pending' ? '배정 대기' : '미연결'}</span>
        <span>{section.prs.length} PR · {checks.filter(c => c.status === 'passed').length}/{section.tests.filter(t => testLevel(t) === 'unit').length} tests</span>
      </span>
    </button>
  </WorkerNode>
}

function Changes(props: Props) {
  const { work, tabId, connected } = props
  const key = 'lastTree.' + tabId + '.' + work.rootId
  const [since, setSince] = useState(() => loadPreference<number | null>(key, null))
  const [all, setAll] = useState(false)
  useEffect(() => {
    if (!connected) return
    // Only a visible tree acknowledges changes. Reading the CLI or visiting a terminal never does.
    const capture = () => {
      if (document.hasFocus() && !document.hidden) savePreference(key, work.cursor)
    }
    const resume = () => {
      if (!document.hasFocus() || document.hidden) return
      setSince(loadPreference<number | null>(key, null))
      setAll(false)
      capture()
    }
    const frame = requestAnimationFrame(capture)
    window.addEventListener('focus', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('focus', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [connected, key, work.cursor])
  const changes = work.events.filter(e => since === null || e.seq > since).reverse()
  if (!changes.length) return <div className="caught-up">No changes since your last visit</div>
  return <section className="tree-changes">
    <header>
      <h3>{since === null ? 'Recent activity' : 'Since your last visit'} · {changes.length}</h3>
      {changes.length > 3 && <button onClick={() => setAll(!all)}>{all ? 'Show less' : 'Show all'}</button>}
      <button onClick={() => setSince(work.cursor)}>Caught up</button>
    </header>
    {changes.slice(0, all ? changes.length : 3).map(event =>
      <details key={event.seq}>
        <summary><span>{work.nodes.find(n => n.id === event.taskId)?.title}</span>
          <span className={'change-kind ' + event.kind}>{event.kind}</span>
          <span>{event.summary}</span></summary>
        <Entry {...props} event={event} />
      </details>)}
    {work.truncated && changes.length === work.events.length && <p className="reason">Showing the latest 150 events.</p>}
  </section>
}

function TaskCard({ node, props, requirement, merge, parent }: {
  node: WorkNode; props: Props; requirement?: string; merge?: boolean; parent?: string
}) {
  const { work, sessions, inspect, open } = props
  const root = node.id === work.rootId
  const linked = sessionsFor(node.id, sessions)
  const running = linked.filter(s => s.processStatus === 'running')
  // A split shell inherits its parent's Task. Prefer the actual agent in
  // this workspace over a shell or a second workspace with the same Task.
  const agents = running.filter(session => session.agent)
  const local = agents.filter(session => props.workspace?.pages.some(page => containsPane(page, session.paneId)))
  const requested = work.open.find(e => e.taskId === node.id)
  const previous = local.find(s => s.id === requested?.sessionId) ?? local.find(s => sessionState(s) === 'waiting') ?? local[0] ??
    (agents.length === 1 ? agents[0] : !root && running.length === 1 ? running[0] : undefined)
  const target = props.connected ? previous : undefined
  const canReconnect = props.connected ? !agents.length && props.resumableTasks?.includes(node.id) : !!previous
  const tests = work.checks.filter(c => c.level === 'unit' && c.taskId === node.id)
  const deps = work.nodes.filter(n => node.worker?.dependsOn.includes(n.id))
  const failed = tests.some(c => c.status === 'failed')
  const stale = tests.some(c => c.status === 'stale')
  const last = node.outcome ?? node.lastUpdate
  const result = node.report && (!last || node.report.at > last.at) ? node.report.text : last?.summary
  const waitingOn = deps.filter(d => node.waitingFor.includes(d.id)).map(d => d.title)
  const title = root ? node.goal || node.title : node.title
  const pending = node.status === 'pending' && node.worker
    ? node.waitingFor.length ? '선행 작업 대기' : '시작 가능' : undefined
  const feedback = nodeFeedback(props, node.id)
  const waiting = props.waiting.get(node.id)
  const status = waiting ? 'waiting' : node.status
  const className = 'tree-node' + feedback.style + ' progress-' + status
  const content = <>
    <button className="tree-main" title={target ? 'Open ' + target.name : 'View details'} aria-pressed={props.selected === node.id}
      onClick={() => {
        if (!target) return inspect(node.id)
        props.feedback.acknowledge(node.id)
        open(target.id)
      }}>
      <span className="node-label">
        <span>{root ? 'Goal' : merge ? '병합' : node.worker?.stage || 'Task'}</span>
        {feedback.badge}
        <NodeState status={status} label={waiting ?? pending} />
      </span>
      <CardTitle title={title} parent={parent} />
      {root && <span className="node-info">{node.planStatus || 'No plan'}{node.planRevision && ' · Rev. ' + node.planRevision}</span>}
      {node.worker && node.worker.role !== title && <span className="node-info latest" title={node.worker.role}>{node.worker.role}</span>}
      {node.commits && <span className="node-info">{node.commits.completed}/{node.commits.total} commits reported complete</span>}
      {node.worker?.branch && <span className="branch-line"><Icon name="branch" size={13} />{node.worker.branch}</span>}
      {requirement && <span className="step-requires"
        title={'After · ' + deps.map(d => d.title + (d.status === 'completed' ? ' ✓' : '')).join(' / ')}>{requirement}</span>}
      {!!waitingOn.length && <span className="node-info latest">대기 · {waitingOn.join(', ')} 완료 후 시작</span>}
      {requested && <span className="next">{requested.summary}</span>}
      {result && <span className="node-info latest" title={result}>{node.status === 'completed' ? '결과' : '최근 보고'} · {result}</span>}
      {node.next && node.status !== 'completed' && <span className="node-info">Next · {node.next}</span>}
      <span className="node-footer">
        <span><Icon name="terminal" size={13} />{!props.connected ? '서버 연결 끊김' : target ? target.name
          : running.length ? running.length + ' terminals' : linked.length || canReconnect ? '세션 종료' : 'Unassigned'}</span>
        {!!tests.length && <span className={failed ? 'failed' : stale ? 'stale' : ''}>
          {tests.filter(c => c.status === 'passed').length}/{tests.length} tests{stale && ' · retest'}
        </span>}
      </span>
    </button>
    {canReconnect && <button type="button" className="node-reconnect" disabled={props.reconnecting}
      aria-label={title + ' 터미널 재연결'} onClick={() => props.reconnect(node.id, props.connected ? undefined : previous?.paneId)}>
      <Icon name="terminal" size={14} />터미널 재연결
    </button>}
    <IconButton className="inspect-node" icon="detail" label={'Inspect ' + node.title} onClick={() => inspect(node.id)} />
  </>
  return root ? <div className={className + ' root'}>{content}</div> :
    <WorkerNode className={className} id={node.id} viewPlan={props.viewPlan}>{content}</WorkerNode>
}

type Schedule = ReturnType<typeof executionRows>

function StageMap({ schedule, props }: { schedule: Schedule; props: Props }) {
  const { rows, labels, preview } = schedule
  if (labels.size < 2 || !rows.every(row => row.every(step => step.known))) return null
  return <div className="stage-map" aria-label="단계별 작업">
    <span>{preview ? '작업 순서 미리보기' : '실행 단계'}</span>
    {rows.map((row, i) => <div className="stage-group" key={i}>
      {i > 0 && <span aria-hidden="true">→</span>}
      <div role="group" aria-label={row.length > 1 ? '병렬 ' + row.length + '개' : '단일 작업'}>
        {row.map(step => {
          const task = step.group ?? step.section ?? step.node!
          const label = labels.get(step.id)
          const { status, prompt } = stepState(step, props.waiting)
          const title = task.title + ' · ' + (prompt ?? statusLabels[status])
          return <button key={step.id} type="button" className={'progress-' + status}
            title={title} aria-label={label + ' · ' + title} aria-pressed={props.selected === step.id}
            onClick={event => {
              props.inspect(step.id)
              const tree = event.currentTarget.closest('.tree-scroll')
              tree?.querySelector('[data-step="' + CSS.escape(step.id) + '"]')?.scrollIntoView({ block: 'center', inline: 'center' })
            }}><ProgressMark status={status} />{label}</button>
        })}
      </div>
    </div>)}
  </div>
}

function GroupCard({ step, props }: { step: Step; props: Props }) {
  const { title, schedule } = step.group!
  const expanded = props.expanded.includes(step.id)
  const { status, prompt } = stepState(step, props.waiting)
  const label = prompt ?? statusLabels[status]
  const feedback = nodeFeedback(props, step.id, [...schedule.labels.keys()])
  return <>
    <button type="button" className={'tree-node tree-group-toggle progress-' + status + feedback.style}
      title={title + ' · ' + label} aria-expanded={expanded} aria-pressed={props.selected === step.id}
      onClick={() => { props.toggle(step.id); props.inspect(step.id) }}>
      <span className="node-label">
        <span className="group-dot" role="img" aria-label={label} />
        <strong>{title}</strong>
      </span>
      {feedback.badge}
    </button>
    {expanded && <TreeLinks edges={treeEdges(schedule.rows)} selected={props.selected}>
      <BranchLevels schedule={schedule} props={props} parent={schedule.labels.size === 1 ? title : undefined} />
    </TreeLinks>}
  </>
}

function Branch({ step, labels, props, parent, row }: {
  step: Step; labels: Schedule['labels']; props: Props; parent?: string; row: number
}) {
  const { id, node, section, deps, merge } = step
  const requirement = deps.length ? deps.map(d => labels.get(d) ?? '?').join(' + ') +
    (node && !node.waitingFor.length ? ' 완료' : ' 완료 후 시작') : ''
  const number = labels.get(id)
  return <div className="tree-branch" data-step={id} data-row={row}>
    {parent == null && <span className="step-number" aria-label={'작업 ' + number}>{number}</span>}
    {step.group && <GroupCard step={step} props={props} />}
    {section && <PlannedCard section={section} props={props} deps={requirement} merge={merge} parent={parent} />}
    {node && <>
      <TaskCard node={node} props={props} requirement={requirement} merge={merge} parent={parent} />
      <Branches parent={node} props={props} />
    </>}
  </div>
}

function RepositoryBox({ column, schedule, props, index }: {
  column: RepositoryColumn; schedule: Schedule; props: Props; index: number
}) {
  const { id, title, members } = column
  const expanded = props.expanded.includes(id)
  const { status, prompt } = memberState(members, props.waiting)
  const completed = members.filter(step => (step.node ?? step.section)!.status === 'completed').length
  const feedback = nodeFeedback(props, id, members.map(m => m.id))
  const owned = new Set(members)
  const rows = schedule.rows.map(row => row.filter(step => owned.has(step)))
  const first = rows.findIndex(row => row.length)
  const last = rows.findLastIndex(row => row.length)
  // Each global rank reserves a header track for repositories that begin
  // here, followed by a common track for the individual tasks.
  return <section className={'repository-box progress-' + status} aria-label={title}
    data-repository={id} style={{ gridColumn: index + 1, gridRow: `${2 * first + 1} / ${2 * last + 3}` }}>
    <button type="button" className="repository-toggle" aria-expanded={expanded}
      data-step={first === 0 ? id : undefined} data-row={first === 0 ? 0 : undefined}
      title={title + ' · ' + (prompt ?? statusLabels[status])} onClick={() => props.toggle(id)}>
      <span className="repo-heading"><Icon name="folder" size={17} /><strong>{title}</strong></span>
      <span className="repo-summary">{feedback.badge}<span className="group-dot" />
        {prompt ?? `완료 ${completed}/${members.length}`}</span>
    </button>
    {rows.map((row, rank) => row.length > 0 && <div className="tree-branches" key={rank}
      style={{ gridRow: 2 * (rank - first) + 2 }}>
      {row.map(step => {
        if (expanded) return <Branch key={step.id} step={step} labels={schedule.labels} props={props} row={rank + 1} />
        const state = stepState(step, props.waiting)
        const name = (step.section ?? step.node!).title
        return <button key={step.id} className={'repo-step progress-' + state.status}
          type="button" data-step={step.id} data-row={rank + 1} aria-pressed={props.selected === step.id}
          title={name + ' · ' + (state.prompt ?? statusLabels[state.status])}
          onClick={() => { props.toggle(id); props.inspect(step.id) }}>
          <ProgressMark status={state.status} />{schedule.labels.get(step.id)}<span>{step.tabTitle || name}</span>
        </button>
      })}
    </div>)}
  </section>
}

function BranchLevels({ schedule, props, parent }: { schedule: Schedule; props: Props; parent?: string }) {
  const { rows, labels, repositories } = schedule
  if (repositories) return <div className="repository-board">
    {repositories.map((column, i) => <RepositoryBox key={column.id} column={column} schedule={schedule} props={props} index={i} />)}
  </div>
  return rows.map((row, i) => (
    <div key={i} className="tree-level">
      <div className="tree-branches">
        {row.map(step => <Branch key={step.id} step={step} labels={labels} props={props} parent={parent} row={i} />)}
      </div>
    </div>
  ))
}

function Branches({ parent, props, schedule }: { parent: WorkNode; props: Props; schedule?: Schedule }) {
  const { work, inspect } = props
  const tests = work.checks.filter(c => c.level === 'integration' && c.planTaskId === parent.id)
  const passed = tests.filter(c => c.status === 'passed').length
  const testId = 'integration:' + parent.id
  const feedback = nodeFeedback(props, testId)
  const root = parent.id === work.rootId
  const devId = 'dev:' + parent.id
  const graph = schedule ?? executionRows(work.nodes.filter(n => n.parentTaskId === parent.id), [])
  const { rows } = graph
  const tail = [...(tests.length ? [testId] : []), ...(root ? [devId] : [])]
  if (!rows.length && !tail.length) return null
  const tailRow = rows.length + Number(!!graph.repositories)
  const branches = <TreeLinks edges={treeEdges(rows, tail, graph.repositories)} selected={props.selected}
    repositories={!!graph.repositories}>
    <BranchLevels schedule={graph} props={props} />
    {!!tests.length && <div className="tree-level integration-level">
      <button className={'tree-node integration-node' + feedback.style} onClick={() => inspect(testId)}
        data-row={tailRow} data-step={testId}>
        <Icon name="check" /><strong>Integration tests</strong>{feedback.badge}
        <span className={tests.some(t => t.status === 'failed') ? 'failed' : passed === tests.length ? 'passed' : 'stale'}>
          {passed}/{tests.length} passed
        </span>
      </button>
    </div>}
    {root && <div className="tree-level">
      <button type="button" className={'tree-node integration-node' + (props.selected === devId ? ' current' : '')}
        data-row={tailRow + Number(!!tests.length)} data-step={devId}
        aria-pressed={props.selected === devId} onClick={() => inspect(devId)}>
        <Icon name="play" /><strong>Dev 환경 배포 및 테스트</strong>
        {props.devStatus && <span className="node-info">{props.devStatus}</span>}
      </button>
    </div>}
  </TreeLinks>
  return rows.length ? <WorkerGroup parent={parent.id} root={root} plan={props.plan} connected={props.connected}>{branches}</WorkerGroup> : branches
}

export function TreeView(input: TreeProps) {
  const { plan } = input
  const live = input.connected ? input.sessions.filter(s =>
    !input.workspace || input.workspace.pages.some(page => containsPane(page, s.paneId))) : []
  const work = treeProgress(workspaceProgress(input.work, plan, input.tabId), live, plan)
  const waiting = treeWaiting(work, live)
  const feedback = useTreeFeedback(input.work, plan)
  const workspace = input.tabId + '.' + work.rootId
  const nodes = work.nodes.filter(n => n.parentTaskId === work.rootId)
  const planned = input.planned ?? []
  const viewKey = 'treeReviewGroups.' + workspace
  const [groupView, setGroupView] = useState(() => loadPreference(viewKey, false))
  const byRepo = executionRows(nodes, planned, plan, 'repositories')
  const canSwitch = !!byRepo.repositories && !!plan?.groups?.length
  const schedule = canSwitch && groupView ? executionRows(nodes, planned, plan) : byRepo
  const repoIds = schedule.repositories?.map(column => column.id)
  const groups = repoIds ?? schedule.rows.flat().filter(step => step.group).map(step => step.id)
  const groupKey = 'treeGroups.' + workspace
  const repoKey = 'treeFoldedRepos.' + workspace
  const [openGroups, setOpenGroups] = useState(() => loadPreference<string[]>(groupKey, []))
  const [folded, setFolded] = useState(() => loadPreference<string[]>(repoKey, []))
  const expanded = repoIds ? repoIds.filter(id => !folded.includes(id)) : openGroups
  function expand(ids: string[]) {
    if (repoIds) {
      const closed = repoIds.filter(id => !ids.includes(id))
      setFolded(closed)
      savePreference(repoKey, closed)
    } else {
      setOpenGroups(ids)
      savePreference(groupKey, ids)
    }
  }
  const props = { ...input, work, feedback, waiting, expanded,
    toggle(id: string) { expand(expanded.includes(id) ? expanded.filter(key => key !== id) : [...expanded, id]) },
    inspect(id: string) { feedback.acknowledge(id); input.inspect(id) },
    viewPlan(id: string) { feedback.acknowledge(id); input.viewPlan(id) },
  }
  const root = work.nodes.find(n => n.id === work.rootId)!
  const children = [...work.nodes.filter(n => n.id !== work.rootId), ...(props.planned ?? [])]
  const count = (status: TreeStatus) => children.filter(child =>
    (waiting.has(child.id) ? 'waiting' : child.status) === status).length
  const blocked = count('blocked')
  const needsInput = count('waiting')
  const awaiting = props.planned?.filter(p => p.status === 'pending').length ?? 0
  // Recorded questions already appear in attention(). Include CLI-only prompts once.
  const prompts = work.nodes.flatMap(node => {
    const label = waiting.get(node.id)
    return label && !work.open.some(note => note.taskId === node.id) ? [label + ' · ' + node.title] : []
  })
  const reasons = [...prompts, ...attention(work)]
  return <TreeCanvas preference={'treeZoom.' + workspace}
    counts={<>
      {children.length ? <>
        <span>{repoIds ? '저장소 ' + repoIds.filter(id => id.startsWith('repository/')).length + ' · 작업' :
          groups.length ? '작업 ' + schedule.labels.size + ' · 에이전트' : '하위 작업'}</span>
        <NodeState status="completed" label={`완료 ${count('completed')} / ${children.length}`} />
        <NodeState status="in_progress" label={`진행 중 ${count('in_progress')}`} />
        {!!needsInput && <NodeState status="waiting" label={`개입 필요 ${needsInput}`} />}
        {!!blocked && <NodeState status="blocked" label={`진행 불가 ${blocked}`} />}
      </> : <NodeState status={waiting.has(root.id) ? 'waiting' : root.status} label={waiting.get(root.id)} />}
      {!!work.checks.length && <span>테스트 통과 {work.checks.filter(c => c.status === 'passed').length} / {work.checks.length}</span>}
    </>}
    actions={!props.connected ? <div className="tree-disconnected" role="status">
      <span>{props.reconnecting ? '터미널 서버에 연결 중…' : '터미널 서버 연결이 끊겼어요. 마지막으로 확인한 상태예요.'}</span>
      <button type="button" disabled={props.reconnecting} onClick={() => props.reconnect()}>서버 재연결</button>
    </div> : plan && <TreePlanActions key={plan.id + '.' + plan.revision} plan={plan} feedback={feedback}
      completed={input.work.discussion ? workStage(input.work, plan) === 'done' :
        implementationComplete(plan, id => input.work.nodes.find(n => n.id === id)?.status)}
      sessions={props.sessions} connected={props.connected} open={props.open} delivered={props.delivered} />}
    overview={<>
      <p><b>{reasons.length ? 'Attention · ' + reasons.length : 'Next'}</b> {reasons[0] ??
        (awaiting ? '하위 에이전트 배정 · ' + awaiting : nextAction(work))}</p>
      {!!groups.length && <div className="tree-group-actions">
        {canSwitch && <button type="button" className="text-action" onClick={() => {
          setGroupView(!groupView)
          savePreference(viewKey, !groupView)
        }}>
          {groupView ? '저장소별 보기' : '계획 그룹별 보기'}
        </button>}
        <button type="button" className="text-action" disabled={groups.every(id => expanded.includes(id))}
          onClick={() => expand(groups)}>전체 펼치기</button>
        <button type="button" className="text-action" disabled={!groups.some(id => expanded.includes(id))}
          onClick={() => expand([])}>전체 접기</button>
      </div>}
      <StageMap schedule={schedule} props={props} />
      {reasons.length > 1 && <details><summary>Other items · {reasons.length - 1}</summary>
        {reasons.slice(1).map((reason, i) => <p key={i}>{reason}</p>)}
      </details>}
      <Changes {...props} />
    </>}>
    <TaskCard node={root} props={props} />
    <Branches parent={root} props={props} schedule={schedule} />
  </TreeCanvas>
}
