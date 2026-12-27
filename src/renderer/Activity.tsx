import { useState } from 'react'
import type { Activity, Evidence, Work, WorkNode } from '../shared/work'
import type { Plan } from '../shared/plan'
import type { TerminalSession } from '../shared/types'
import { Icon } from './icons'
import { progressSteps, resumeNotes, selectedChecks } from './resume'
import { loadPreference, savePreference } from './workspace'

export interface WorkProps {
  work: Work
  sessions: TerminalSession[]
  open: (id: string) => void
}

export function Stamp({ at }: { at: number }) {
  const date = new Date(at)
  return <time dateTime={date.toISOString()} title={date.toLocaleString()}>
    {date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
  </time>
}

export function EvidenceView({ event }: { event: Activity }) {
  const [data, setData] = useState<Evidence>()
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState(false)
  if (!event.hasEvidence) return null
  const git = data?.git
  return <div className="evidence">
    <button className="text-action" aria-expanded={expanded} onClick={() => {
      setExpanded(!expanded)
      if (!expanded && !data) {
        setError('')
        window.munni.work.evidence(event.taskId, event.seq).then(setData).catch(e => setError(String(e)))
      }
    }}>{expanded ? 'Hide evidence' : 'View evidence'}</button>
    {expanded && <div className="evidence-body">
      {!data && <p>{error || 'Loading…'}</p>}
      {data?.original && <><h4>Original</h4><pre>{data.original}</pre></>}
      {git && <>
        <h4>Git · {git.branch || 'Detached HEAD'}</h4>
        <code>{git.cwd}</code>
        <pre>{git.head || 'No commits'}{'\n'}{git.status || 'Clean working tree'}</pre>
        {git.diff && <><h4>Diff</h4><pre>{git.diff}</pre></>}
      </>}
      {data?.log !== undefined && <><h4>Output</h4><pre>{data.log || 'No output'}</pre></>}
      {data?.screenshot && <img alt="Test evidence" src={data.screenshot} />}
    </div>}
  </div>
}

export function Entry({ event, work, sessions, open }: WorkProps & { event: Activity }) {
  const task = work.nodes.find(n => n.id === event.taskId)
  const session = sessions.find(s => s.id === event.sessionId)
  return <article className={'activity ' + event.kind}>
    <div className="event-label"><span>#{event.seq} · {event.kind}</span><Stamp at={event.at} /></div>
    <div className="event-task">{task?.title}{event.planRevision && ' · Rev. ' + event.planRevision}</div>
    <p>{event.summary}</p>
    {event.reason && <p className="reason">{event.reason}</p>}
    {event.resolves && <small>Resolves #{event.resolves}</small>}
    {event.next && <p className="next">Next · {event.next}</p>}
    {event.run && <p className="reason">{event.run.source === 'reported' ? 'Agent report' : 'Exit ' + event.run.exitCode} · Rev. {event.run.revision}</p>}
    {session && <button className="text-action" onClick={() => open(session.id)}><Icon name="terminal" />{session.name}</button>}
    <EvidenceView event={event} />
  </article>
}

function Steps({ phases }: { phases: ReturnType<typeof progressSteps> }) {
  return <ol className="phase-list" aria-label="Plan phases">
    {phases.map((step, index) => <li key={step.id} className={step.status}>
      <label><input type="checkbox" disabled checked={step.status === 'completed'} />
        <span>{index + 1}. {step.title}</span>
      </label>
      {step.status === 'in_progress' && <small>진행 중</small>}
      {step.status === 'blocked' && <small>중단됨</small>}
    </li>)}
  </ol>
}

// Old discussion notes contain just one string. Keep the journal intact and
// split only where it records a speaker or a recognizable request boundary.
export function conversationParts(event: Pick<Activity, 'question' | 'summary'>) {
  if (event.question) return { question: event.question, answer: event.summary }
  const text = event.summary.trim()
  const marked = text.match(/^(?:(?:나|사용자|질문|요청|user|q)\s*[:：]\s*)?(.+?)(?:\s+|[|→]\s*)(?:AI|에이전트|답변|응답|assistant|a)\s*[:：]\s*(.+)$/is)
  if (marked) return { question: marked[1].trim(), answer: marked[2].trim() }
  const request = text.match(/^((?:사용자|유저|내가|요청|질문).+?(?:요청(?:함|했음|했다)?|질문(?:함)?|고자 함|원함|문의함)[.!?])\s+(.+)$/s)
  if (request) return { question: request[1], answer: request[2] }
  const question = text.match(/^(.+?[?？])\s+(.+)$/s)
  if (question) return { question: question[1], answer: question[2] }
  return { question: undefined, answer: text }
}

function Conversation({ event, latest }: { event: Activity; latest: boolean }) {
  const [expanded, setExpanded] = useState<boolean>()
  const show = expanded ?? latest
  const { question, answer } = conversationParts(event)
  return <article className="conversation">
    <button type="button" className="turn-toggle" aria-expanded={show} onClick={() => setExpanded(!show)}
      title={!event.question && question ? '이전 요약의 문장 구분을 기준으로 나눈 대화예요.' : undefined}>
      {question && <span className="turn-question"><b>나</b><span>{question}</span></span>}
      <span className="turn-answer"><b>{question ? 'AI' : '기록'}</b><span>{answer}</span></span>
    </button>
    {show && <EvidenceView event={event} />}
  </article>
}

function Progress({ work, node, plan, integration, tests, git, dev }: {
  work: Work; node: WorkNode; plan: Plan; integration?: boolean
  tests?: (failed: boolean) => void; git?: () => void; dev?: () => void
}) {
  const phases = progressSteps(work, plan, node)
  const commits = plan.prs?.flatMap(pr => pr.commits) ?? []
  const checks = selectedChecks(work, plan, node, integration)
  const count = (status: string) => checks.filter(c => c.status === status).length
  const failed = count('failed'), passed = count('passed')
  const complete = phases.length ? phases.every(s => s.status === 'completed') : node.status === 'completed'
  const showSteps = (plan.phases?.length || plan.workers?.length) && phases.length && !integration
  const stats = [
    ...(showSteps ? [{ label: '구현', steps: phases }] : []),
    ...(!integration && commits.length ? [{ label: '커밋', steps: commits }] : []),
  ]
  if (!stats.length && !checks.length) return null
  return <section className="resume-progress" aria-label="현재 진행 상황">
    {stats.map(({ label, steps }) => {
      const done = steps.filter(s => s.status === 'completed').length
      return <div className="resume-metric" key={label}>
        <span>{label}</span><progress aria-label={label} value={done} max={steps.length} />
        <b>{done} / {steps.length}</b>
      </div>
    })}
    {!!checks.length && <>
      <div className="resume-metric">
        <span>{checks.every(c => c.level === 'integration') ? '통합 테스트' : '테스트'}</span>
        <progress aria-label="테스트 통과" value={passed} max={checks.length} /><b>{passed} / {checks.length}</b>
      </div>
      <div className="resume-checks">
        <span>통과 {passed}</span>
        {!!failed && <button type="button" onClick={() => tests?.(true)} title="실패한 테스트 보기">실패 {failed}</button>}
        {!!count('stale') && <span>재검증 {count('stale')}</span>}
        {!!count('not_run') && <span>미실행 {count('not_run')}</span>}
        {!!count('skipped') && <span>건너뜀 {count('skipped')}</span>}
        {tests && <button type="button" onClick={() => tests(false)}>결과 보기</button>}
      </div>
    </>}
    {complete && !integration && <div className="resume-links">
      {git && <button className="text-action" onClick={git}>변경 사항 검토</button>}
      {dev && plan.dev && <button className="text-action" onClick={dev}>Dev 배포 대상 검토</button>}
    </div>}
    {!!phases.length && !integration && <details className="resume-steps">
      <summary>단계별 진행 상황</summary><Steps phases={phases} />
    </details>}
  </section>
}

function ResumeNote({ title, event, work, open, sessions }: WorkProps & { title: string; event: Activity }) {
  const source = work.nodes.find(n => n.id === event.taskId)
  const live = sessions.find(s => s.id === event.sessionId && s.taskId === event.taskId && s.processStatus === 'running')
  return <div className="resume-note">
    <div className="resume-caption"><strong>{title}</strong><Stamp at={event.at} /></div>
    {source && source.id !== work.rootId && <small>{source.tabName || source.title}</small>}
    <p>{event.summary}</p>
    {event.reason && <p className="reason">{event.reason}</p>}
    {event.next && <p className="next">당시 계획 · {event.next}</p>}
    {live && <button className="text-action" onClick={() => open(live.id)}><Icon name="terminal" />터미널 열기</button>}
    <EvidenceView event={event} />
  </div>
}

export function ContextPanel(props: WorkProps & {
  node: WorkNode; plan?: Plan; integration?: boolean; scopeTitle?: string; workspaceId?: string
  tests?: (failed: boolean) => void; git?: () => void; dev?: () => void
}) {
  const { work, node, plan, scopeTitle, workspaceId } = props
  const scoped = !!scopeTitle
  const [filter, setFilter] = useState<'all' | 'decisions' | 'changes'>('all')
  const { turns, recent, decision, update } = resumeNotes(work, node, plan, scoped)
  const root = node.id === work.rootId
  const checkpoint = 'contextSeen.' + workspaceId + '.' + node.id + (scoped ? '.' + plan?.phases.map(p => p.id).join('.') : '')
  const [since, setSince] = useState(() => loadPreference<number | null>(checkpoint, null))
  const [failedSave, setFailedSave] = useState(false)
  const unread = since === null ? [] : recent.filter(e => e.seq > since)
  const truncated = work.truncated && since !== null && since < work.events[0]?.seq - 1
  const activities = recent.filter(e => filter === 'decisions'
    ? ['decision', 'resolution'].includes(e.kind)
    : ['implementation', 'plan', 'change', 'deviation', 'progress', 'commit', 'task', 'test'].includes(e.kind)).reverse()
  const goal = scopeTitle || (root ? node.goal || node.title : node.worker?.role || node.title)
  const lastRequest = turns.findLast(e => e.question && e.taskId === node.id)
  return <section className="activity-panel">
    <div className="resume-goal">
      <div className="resume-caption"><strong>{scoped ? '선택한 작업' : root ? '작업 목표' : '담당 작업'}</strong>
        {plan && <span>Rev. {plan.revision} · {plan.status === 'draft' ? '초안' : '확정'}</span>}
      </div>
      <h3>{goal}</h3>
      {!root && !scoped && node.goal && node.goal !== goal && <p className="reason">{node.goal}</p>}
      {lastRequest && lastRequest.question !== goal && <p className="resume-request">최근 요청 · {lastRequest.question}</p>}
      {!scoped && node.description && node.description !== goal && <details><summary>작업 설명</summary><p>{node.description}</p></details>}
      {!plan && !node.planRevision && <p className="next">메인 에이전트와 대화</p>}
      {node.implementation && node.implementation.planId === plan?.id && node.planStatus === 'draft' &&
        <p className="next">{node.implementation.summary}</p>}
    </div>
    {plan && <Progress {...props} plan={plan} />}
    {workspaceId && recent.length > 0 && <div className="resume-checkpoint">
      <span>{since === null ? '최근 활동' : '지난 확인 이후 ' + unread.length + (truncated ? '+' : '') + '건'}</span>
      {(since === null || unread.length > 0) && <button type="button" onClick={() => {
        const saved = savePreference(checkpoint, work.cursor)
        if (saved) setSince(work.cursor)
        setFailedSave(!saved)
      }}>여기까지 확인</button>}
      {failedSave && <span role="alert">확인 위치를 저장하지 못했어요.</span>}
    </div>}
    {unread.length > 0 && <details className="resume-unread"><summary>새 활동 보기</summary>
      {unread.slice().reverse().map(event => <Entry key={event.seq} event={event} {...props} />)}
    </details>}
    {update && <ResumeNote {...props} key={update.seq} event={update} title="마지막 진행 기록" />}
    {decision && <ResumeNote {...props} key={decision.seq} event={decision} title={decision.kind === 'decision' ? '최근 결정' : '최근 해결 사항'} />}
    <nav className="context-filter" aria-label="Activity type">
      {(['all', 'decisions', 'changes'] as const).map(f => <button key={f} aria-pressed={f === filter}
        onClick={() => setFilter(f)}>{{ all: '대화', decisions: '결정', changes: '변경' }[f]}</button>)}
    </nav>
    {filter === 'all' ? <>
      {!turns.length && <p className="reason">아직 기록된 대화가 없어요.</p>}
      {turns.map(event => <Conversation key={event.seq} event={event} latest={event === turns.at(-1)} />)}
    </> : <>
      {work.truncated && <p className="reason">최근 워크스페이스 활동 150건에서 표시합니다.</p>}
      {!activities.length && <p className="reason">해당 기록이 없어요.</p>}
      {activities.map(event => <Entry key={event.seq} event={event} {...props} />)}
    </>}
  </section>
}
