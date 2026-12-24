import { useState } from 'react'
import type { Activity, Evidence, Work, WorkNode } from '../shared/work'
import type { Plan } from '../shared/plan'
import type { TerminalSession } from '../shared/types'
import { Icon } from './icons'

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

function Next({ plan, node }: { plan?: Plan; node: WorkNode }) {
  if (!plan) return node.planRevision ? null : <p className="next">메인 에이전트와 대화</p>
  // Older plans have no explicit phases. Preserve the existing progress sources.
  const steps = plan.phases?.length ? plan.phases : plan.prs.flatMap(pr =>
    pr.commits.map(c => ({ id: c.id, title: c.message, status: c.status })))
  const phases = steps.length ? steps : [{ id: node.id, title: node.worker?.role || plan.goal, status: node.status }]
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

export function ContextPanel(props: WorkProps & { node: WorkNode; plan?: Plan }) {
  const { work, node, plan } = props
  const [filter, setFilter] = useState<'all' | 'decisions' | 'changes'>('all')
  const root = node.id === work.rootId
  const relevant = (e: Activity) => root || e.taskId === node.id
  const open = work.open.filter(relevant)
  const turns = (work.conversations ?? work.events).filter(e => relevant(e) &&
    (e.kind === 'turn' || e.kind === 'discussion'))
  // A reply in one worker must not clear another worker's reminder.
  const latest = new Map(turns.map(turn => [turn.taskId, turn]))
  const actions = new Set([...latest.values()].flatMap(turn => turn.action ? [turn.action] : []))
  const activities = work.events.filter(e => relevant(e) && (filter === 'decisions'
    ? ['decision', 'resolution'].includes(e.kind)
    : ['plan', 'change', 'deviation', 'progress', 'commit', 'task', 'test'].includes(e.kind))).reverse()
  return <section className="activity-panel">
    {(actions.size > 0 || open.length > 0) && <div className="open-list">
      <div className="plan-kicker">내가 할 일</div>
      {[...actions].map(action => <p key={action} className="next">{action}</p>)}
      {open.map(event => !actions.has(event.summary) && <div key={event.seq}>
        <p>{event.summary}</p>
        {event.reason && <p className="reason">{event.reason}</p>}
        <EvidenceView event={event} />
      </div>)}
    </div>}
    <div className="plan-summary">
      <div className="plan-meta"><span className={'status-dot ' + node.status} />{node.status.replace('_', ' ')}</div>
      <h3>{root ? node.goal || node.title : node.worker?.role || node.title}</h3>
      {node.description && <p>{node.description}</p>}
      {!root && node.goal && <p className="reason">Goal · {node.goal}</p>}
      <div className="plan-kicker">Next</div>
      <Next plan={plan} node={node} />
    </div>
    <nav className="context-filter" aria-label="Activity type">
      {(['all', 'decisions', 'changes'] as const).map(f => <button key={f} aria-pressed={f === filter}
        onClick={() => setFilter(f)}>{f}</button>)}
    </nav>
    {filter === 'all' ? <>
      {!turns.length && <p className="reason">아직 기록된 대화가 없어요.</p>}
      {turns.map(event => <Conversation key={event.seq} event={event} latest={event === turns.at(-1)} />)}
    </> : <>
      {work.truncated && <p className="reason">Showing the latest 150 workspace events.</p>}
      {!activities.length && <p className="reason">No matching activity yet.</p>}
      {activities.map(event => <Entry key={event.seq} event={event} {...props} />)}
    </>}
  </section>
}
