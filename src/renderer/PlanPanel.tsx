import { useRef, useState } from 'react'
import type { Plan, PlanGroup, TestPlan } from '../shared/plan'
import { planSections, type PlanSection } from '../shared/plan-sections'
import type { TerminalSession } from '../shared/types'
import { testLevel, type Work } from '../shared/work'
import { TestCriteria } from './TestCriteria'
import { Stamp } from './Activity'
import { usePlanReview } from './PlanReview'
import { loadPreference, savePreference } from './workspace'
import { PullRequestTitle, prTarget } from './PullRequest'

const labels = { pending: 'Pending', in_progress: 'In progress', completed: 'Completed', blocked: 'Blocked' }

function brief(section: PlanSection) {
  // Existing plans have no summary. Use the selected work's own scope only.
  const purposes = section.prs.flatMap(pr => pr.commits.map(c => c.purpose)).filter(Boolean)
  const text = [...new Set(purposes)].join(' · ') ||
    section.body.split(/\r?\n/).find(line => line.trim() && !/^\s*#{2,4}\s/.test(line)) || ''
  return text.length > 160 ? text.slice(0, 159) + '…' : text
}

// Older plans have no section boundaries. Use only their explicitly linked
// deliverables and checks, keeping the full reviewable body in the same place.
function legacyOverview(section: PlanSection) {
  if (!section.summary || section.body.length < 500) return
  const changes = section.prs.flatMap(pr => pr.commits).filter(c => c.message && c.purpose)
  if (!changes.length) return
  const checks = section.tests.filter(test => test.then)
  return <div className="prose-overview">
    {changes.map(c => <div key={c.id}>
      <h5>{c.message.replace(/^\[[A-Z]+\]\s+/, '')}</h5>
      <p>{c.purpose}</p>
      {!!c.changes.length && <details>
        <summary>상세 구현 · 커밋 계획</summary>
        <ul>{c.changes.map((text, i) => <li key={i}>{text}</li>)}</ul>
      </details>}
    </div>)}
    {!!checks.length && <details>
      <summary>완료 조건 · 연결된 테스트 {checks.length}개</summary>
      <ul>{checks.map(test => <li key={test.id}>{test.then}</li>)}</ul>
    </details>}
  </div>
}

function testKind(test: TestPlan) {
  const integration = testLevel(test) === 'integration'
  const level = integration ? '통합' : '단위'
  const type = test.type.trim()
  const redundant = integration ? /^(통합|integration)(\s*(테스트|tests?))?$/i : /^(단위|unit)(\s*(테스트|tests?))?$/i
  return level + ' 테스트' + (type && !redundant.test(type) ? ' · ' + type : '')
}

function Tests({ section, review }: {
  section: PlanSection; review: ReturnType<typeof usePlanReview>
}) {
  const { tests } = section
  return <section className="test-plan">
    <h4 className="plan-kicker">Test plan <span>· {tests.length}</span></h4>
    {!tests.length && <p className="reason">No planned tests.</p>}
    {tests.map(test => review.testRow(test, <details className="check-detail">
      <summary>
        <span className="test-heading">
          <strong>{test.name}</strong>
          <span className="test-kind">{testKind(test)}</span>
        </span>
        <span className="test-purpose">{test.purpose}</span>
      </summary>
      <TestCriteria view="plan" test={test} />
    </details>))}
  </section>
}

function PullRequests({ section, directory }: { section: PlanSection; directory?: string }) {
  return <>
    <h4 className="plan-kicker">Pull requests &amp; commits · {section.prs.length}</h4>
    {!section.prs.length && <p className="reason">No planned pull requests.</p>}
    {section.prs.map(pr => <div className="git-pr" key={pr.id}>
      <details>
        <summary><PullRequestTitle pr={pr} directory={directory} /></summary>
        <p>{pr.purpose}</p><p className="reason">{prTarget(pr).scope}</p>
      </details>
      {pr.commits.map(commit => <details key={commit.id}>
        <summary><span className={'status-dot ' + commit.status} /> {commit.order}. {commit.message}</summary>
        <div className="plan-meta">{labels[commit.status]}</div>
        <p>{commit.purpose}</p>
        {!!commit.changes.length && <ul>{commit.changes.map((change, i) => <li key={i}>{change}</li>)}</ul>}
        {commit.plannedFiles.map((file, i) => <code key={i}>{file}</code>)}
        {commit.testIds.map(id => <p key={id} className="reason">{section.tests.find(t => t.id === id)?.name ?? id}</p>)}
      </details>)}
    </div>)}
  </>
}

export function PlanPanel({ plan, taskId, work, sessions, open, focused, group }: {
  focused?: boolean
  group?: PlanGroup
  plan: Plan; taskId: string; work: Work; sessions: TerminalSession[]; open: (id: string) => void
}) {
  const sections = planSections(plan, work.nodes, taskId)
  const worker = taskId !== plan.taskId ? work.nodes.find(n => n.id === taskId) : undefined
  const local = focused || taskId !== plan.taskId
  const single = local && sections.length === 1 ? sections[0] : undefined
  const sameGroup = group && sections.length === 1 && sections[0].title === group.title
  const showOrder = !single && !sameGroup
  const title = single?.title ?? worker?.title
  const summary = single?.summary || worker?.description || worker?.worker?.role || (single && brief(single))
  const before = work.nodes.filter(n => worker?.worker?.dependsOn.includes(n.id))
  const after = worker ? work.nodes.filter(n => n.worker?.dependsOn.includes(taskId)) : []
  const main = sessions.filter(s => s.processStatus === 'running' && s.taskId === work.rootId && s.agent)
  const review = usePlanReview(plan, main, open)
  const targets = useRef(new Map<string, HTMLElement>())
  const titles = new Map(work.nodes.map(n => [n.id, n.title]))
  const directories = new Map(work.nodes.map(n => [n.id, n.effectiveWorkingDirectory]))
  const foldKey = 'planFold.' + plan.id + (focused ? '.tree' : '.' + taskId)
  const [folded, setFolded] = useState(() => new Set(loadPreference<string[]>(foldKey, [])))
  const allFolded = sections.every(s => folded.has(s.id))
  function fold(ids: string[], collapse: boolean) {
    const next = new Set(folded)
    for (const id of ids) {
      if (collapse) next.add(id)
      else next.delete(id)
    }
    setFolded(next)
    savePreference(foldKey, [...next])
  }
  return <section className="plan-view" aria-label="Implementation plan">
    {review.toolbar}
    {review.unplacedDraft(plan.tests, sections)}
    <header className="plan-summary">
      <div className="plan-meta"><strong className={'plan-state ' + plan.status}>{plan.status}</strong>
        <span>Rev. {plan.revision}</span> · <Stamp at={plan.updatedAt} /></div>
      <h3>{local ? title : plan.goal}</h3>
      {local ? <>
        {summary && <p className="plan-approach">{summary}</p>}
        {!!before.length && <p className="reason">선행 작업 · {before.map(n => n.title).join(', ')}</p>}
        {!!after.length && <p className="reason">후속 작업 · {after.map(n => n.title).join(', ')}</p>}
      </> : <p className="plan-approach">{plan.approach}</p>}
      {!local && plan.groups?.map(g => <details key={g.id} open={!!group} className="plan-group">
        <summary>{!group && g.title + ' · '}에이전트 {g.phaseIds.length}명</summary>
        {!group && g.summary && <p>{g.summary}</p>}
        {g.repository && <p className="plan-meta">{g.repository}<br />{g.branch} → {g.base}<br />최종 worktree · {g.worktree}</p>}
        {g.prId && <p>{plan.prs.find(pr => pr.id === g.prId)?.title}</p>}
        {!sameGroup && <ul>{g.phaseIds.map(id => <li key={id}>{id === g.mergePhaseId ? '병합 · ' : '구현 · '}
          {plan.phases.find(p => p.id === id)?.title}</li>)}</ul>}
      </details>)}
      {!local && plan.dev && <details className="plan-group">
        <summary>Dev 환경 배포 및 테스트 · {plan.devBuild?.buildOnly ? 'Docker 이미지 빌드' : plan.dev.project}</summary>
        {!plan.devBuild?.buildOnly && <p className="plan-meta">{plan.dev.composeFile}</p>}
        {plan.dev.services.map(s => <p key={s.name}>{s.name} · {s.worktree}</p>)}
        <ol>{plan.dev.scenarios.map((s, i) => <li key={i}>{s}</li>)}</ol>
      </details>}
      {plan.confirmedAt != null && <div className="plan-meta">Confirmed <Stamp at={plan.confirmedAt} /></div>}
      {showOrder && <><h4 className="plan-kicker plan-order-heading">Task order
        <button type="button" className="text-action" onClick={() => fold(sections.map(s => s.id), !allFolded)}>
          {allFolded ? '전체 펼치기' : '전체 접기'}
        </button>
      </h4>
      <ol className="plan-order">{sections.map(section => {
        const worker = plan.workers.find(w => w.taskId === section.taskId)
        return <li key={section.id}>
          <button type="button" onClick={() => {
            fold([section.id], false)
            requestAnimationFrame(() => targets.current.get(section.id)?.scrollIntoView({ block: 'start' }))
          }}>
            <span className={'status-dot ' + section.status} title={labels[section.status]} /> {section.title}
          </button>
          {!!worker?.dependsOn.length && <p className="reason">After {worker.dependsOn.map(id => titles.get(id) ?? id).join(', ')}</p>}
        </li>
      })}</ol></>}
    </header>
    {sections.map((section, index) => <article key={section.id} className="plan-task"
      ref={element => { if (element) targets.current.set(section.id, element); else targets.current.delete(section.id) }}>
      {showOrder && <h3 className="plan-task-heading">
        <button type="button" aria-expanded={!folded.has(section.id)} onClick={() => fold([section.id], !folded.has(section.id))}>
          <span className="fold-arrow" aria-hidden="true">›</span>
          <span>{/^\d+\s*[·.)]/.test(section.title) ? section.title : (index + 1) + '. ' + section.title}</span>
        </button>
      </h3>}
      <div hidden={showOrder && folded.has(section.id)}>
        {!single && section.summary && (!sameGroup || section.summary !== plan.approach) &&
          <p className="plan-approach">{section.summary}</p>}
        {!local && section.taskId !== plan.taskId && <div className="plan-meta">{titles.get(section.taskId)} · {
          plan.workers.find(w => w.taskId === section.taskId)?.role}</div>}
        {review.prose(section, legacyOverview(section))}
        <Tests section={section} review={review} />
        <PullRequests section={section} directory={directories.get(section.taskId)} />
      </div>
    </article>)}
    {!local && review.removed}
    <footer>
      {review.history}
      <details><summary>Change history · {plan.history.length}</summary>
        {[...plan.history].reverse().map(entry => <article key={entry.revision}>
          <div className="plan-meta">Rev. {entry.revision} · <Stamp at={entry.at} /></div>
          <ul>{entry.changes.map((change, j) => <li key={j}>{change}</li>)}</ul>
          {entry.reason && <p className="reason">{entry.reason}</p>}
        </article>)}
      </details>
    </footer>
  </section>
}
