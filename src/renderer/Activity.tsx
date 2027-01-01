import { DiscussionBrowse, DiscussionPath, PhaseContext } from './Discussion'
import { workStage, type Resume } from '../shared/context-recovery'
import { useContext, useEffect, useRef, useState } from 'react'
import type { Activity, Evidence, Work, WorkNode } from '../shared/work'
import type { Plan } from '../shared/plan'
import type { TerminalSession } from '../shared/types'
import { Icon } from './icons'
import { progressSteps, resumeNotes, selectedChecks } from './resume'
import { workspaceProgress } from './plan-tree'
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

function eventSession(sessions: TerminalSession[], event: Activity) {
  return sessions.find(s => s.id === event.sessionId && s.taskId === event.taskId &&
    s.processStatus === 'running' && (!event.conversationRef || s.conversationRef === event.conversationRef))
}

export function Entry({ event, work, sessions, open }: WorkProps & { event: Activity }) {
  const task = work.nodes.find(n => n.id === event.taskId)
  const session = eventSession(sessions, event)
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
  const live = eventSession(sessions, event)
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

function conversationPage(work: Work) {
  const list = (work.conversations ?? work.events).filter(e => e.kind === 'turn' || e.kind === 'discussion')
  const before = list[0]?.seq ?? work.events[0]?.seq
  // A short dedicated conversation page contains every older exchange, even
  // if the activity log itself was truncated by changes and test results.
  const more = work.truncated && (!work.conversations || work.conversations.length >= 150)
  return { list, before: more ? before : undefined }
}

function History({ work, node, scoped, plan, workspaceId, selected, conversationRef, after }: {
  work: Work; node: WorkNode; scoped: boolean; plan?: Plan; workspaceId?: string
  selected?: TerminalSession; conversationRef?: string; after?: number
}) {
  const page = conversationPage(work)
  const [older,setOlder] = useState<{ list:Activity[]; before?:number }>()
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState(false)
  const disposed = useRef(false)
  const loading = useRef(false)
  useEffect(() => {
    disposed.current = false
    return () => { disposed.current = true }
  }, [])
  const ids = new Set(scoped ? plan?.phases.map(p => p.taskId).filter(Boolean) : [node.id])
  const matches = (e:Activity) => ids.has(e.taskId) && (!e.workspaceId || !workspaceId || e.workspaceId === workspaceId) &&
    (e.conversationRef ? e.conversationRef === conversationRef : !selected || !e.sessionId || e.sessionId === selected.id)
  const union = (a:Activity[],b:Activity[]) => [...new Map([...a,...b].map(e => [e.seq,e])).values()].sort((x,y)=>y.seq-x.seq)
  const list = union(older?.list ?? [],page.list).filter(matches)
  const before = older ? older.before : page.before
  // Retain the live boundary as newer entries push already loaded items off page one.
  useEffect(() => {
    if (older) setOlder(prev => prev && ({ ...prev,list:union(prev.list,page.list) }))
  },[work.cursor])
  async function load() {
    if (!before || loading.current) return
    loading.current = true
    setBusy(true)
    setError(false)
    let cursor:number | undefined = before
    setOlder(prev => prev ?? { list: page.list, before })
    let accumulated: Activity[] = []
    try {
      do {
        const result = await window.munni.work.show(node.id,cursor)
        if (disposed.current || result.rootId !== work.rootId) return
        const next = conversationPage(result)
        accumulated = next.list.filter(matches)
        cursor = next.before && next.before < cursor ? next.before : undefined
        if (accumulated.length) break
      } while (cursor)
      setOlder(prev => ({ list: union(prev?.list ?? [], accumulated), before: cursor }))
    } catch {
      if (!disposed.current) setError(true)
    } finally {
      loading.current = false
      if (!disposed.current) setBusy(false)
    }
  }
  // Recent pages may be entirely from another worker or conversation.
  useEffect(() => {
    if (!list.length && before && !busy && !error) void load()
  }, [list.length, before, busy, error])
  return <>
    {after !== undefined && list.some(e=>e.seq>after) && <h4>후속 논의</h4>}
    {!list.length && !before && <p className="reason">아직 기록된 대화가 없어요.</p>}
        {list.filter(e=>after===undefined || e.seq>after).map((event,i) => <Conversation key={event.seq} event={event} latest={i===0} />)}
    {after !== undefined && list.some(e=>e.seq<=after) && <details className="before-handoff">
      <summary>구현 인계 전 문답</summary>
      {list.filter(e=>e.seq<=after).map(event=><Conversation key={event.seq} event={event} latest={false} />)}
    </details>}
    {before && <button className="text-action earlier-turns" disabled={busy} onClick={() => void load()}>
      {busy ? '불러오는 중…' : error ? '다시 시도' : '이전 문답 더 보기'}</button>}
  </>
}

export function ContextPanel(props: WorkProps & {
  expandDiscussion?: (id: string) => void
  node: WorkNode; plan?: Plan; integration?: boolean; scopeTitle?: string; scopeSummary?: string; workspaceId?: string
  fullPlan?: Plan; original?: Work; selected?: TerminalSession
  tests?: (failed: boolean) => void; git?: () => void; dev?: () => void
}) {
  const reading = useContext(DiscussionBrowse)
  const { work, node, plan, scopeTitle, workspaceId } = props
  const scoped = !!scopeTitle
  const { selected, fullPlan = plan, original = work } = props
  const root = node.id === work.rootId
  const nodeView = scoped || (!root && !!node.worker && plan?.taskId === work.rootId)
  const phases = plan?.phases.filter(p => scoped || p.taskId === node.id) ?? []
  const unassigned = scoped && !phases.some(p => p.taskId)
  const [filter, setFilter] = useState<'all' | 'decisions' | 'changes'>(nodeView ? 'changes' : 'all')
  const stage = workStage(original,fullPlan)
  const planning = stage === 'planning' || stage === 'review' || stage === 'confirmed'
  const done = stage === 'done'
  const [context,setContext] = useState<{ conversationRef?:string; resume?:Resume } | null>(null)
  useEffect(() => {
    if (!selected || !workspaceId || nodeView || selected.taskId !== node.id || !selected.agent) return
    let seq = 0
    const read = () => {
      const n = ++seq
      void window.munni.quick.summary({ sessionId:selected.id,paneId:selected.paneId,tabId:workspaceId,taskId:node.id })
        .then(value => { if (n === seq) setContext(value) }).catch(() => { if (n === seq) setContext(null) })
    }
    read()
    const off = window.munni.quick.onChanged(id => { if (id === selected.id) read() })
    return () => { seq++; off() }
  },[workspaceId,selected?.id,selected?.agent,node.id,nodeView,work.cursor,stage])
  const conversationRef = selected?.conversationRef ?? context?.conversationRef
  const visible = (e: Activity) => {
    if (e.workspaceId && workspaceId && e.workspaceId !== workspaceId) return false
    if (e.taskId !== node.id) return e.kind !== 'turn' && e.kind !== 'discussion'
    return !e.conversationRef || !selected || e.conversationRef === conversationRef
  }
  const notes = resumeNotes(work, node, plan, scoped, visible)
  const { recent, decision } = notes
  const showActivity = nodeView ? !unassigned && (recent.length > 0 || notes.turns.length > 0 || !!notes.update || !!decision)
    : !work.discussion || !planning || recent.length > 0 || (work.conversations ?? work.events).length > 0 || work.truncated
  const checkpoint = 'contextSeen.' + workspaceId + '.' + node.id + (selected?.conversationRef ? '.' + selected.conversationRef : '') + (scoped ? '.' + plan?.phases.map(p => p.id).join('.') : '')
  const [since, setSince] = useState(() => loadPreference<number | null>(checkpoint, null))
  const [failedSave, setFailedSave] = useState(false)
  const unread = since === null ? [] : recent.filter(e => e.seq > since)
  const truncated = work.truncated && since !== null && since < work.events[0]?.seq - 1
  const journal = [...recent]
  const latest = filter === 'decisions' ? decision : notes.update
  if (nodeView && latest && !recent.some(e => e.seq === latest.seq)) journal.unshift(latest)
  const activities = journal.filter(e => filter === 'decisions'
    ? ['decision', 'resolution'].includes(e.kind)
    : ['implementation', 'plan', 'change', 'deviation', 'progress', 'commit', 'task', 'test'].includes(e.kind)).reverse()
  const goal = scopeTitle || (root ? node.goal || node.title : node.worker?.role || node.title)
  const nextCheck = plan && selectedChecks(work,plan,node,props.integration).find(c=>c.status !== 'passed')
  const assigned = new Set([...(plan?.workers ?? []), ...(plan?.phases ?? [])].map(item => item.taskId))
  const progress = workspaceProgress(work, fullPlan, workspaceId)
  const agents = progress.nodes.filter(n => n.id !== work.rootId && assigned.has(n.id) && (scoped || root || n.id === node.id))
  const update = stage === 'implementing' || done ? [...agents, ...progress.nodes.filter(n => !scoped && n.id === node.id)]
    .flatMap(n => n.lastUpdate && visible(n.lastUpdate) ? n.lastUpdate : [])
    .sort((a, b) => b.seq - a.seq)[0] : notes.update
  const resume = !nodeView && planning && selected?.agent && context?.conversationRef === conversationRef && context?.resume
  const outcome = done && !scoped ? node.outcome : undefined
  return <section className="activity-panel" data-stage={stage}>
    {work.discussionError && <p role="alert">{work.discussionError}</p>}
    {nodeView && fullPlan && <PhaseContext title={scopeTitle || node.title} summary={props.scopeSummary || node.worker?.role}
      plan={fullPlan} phases={phases} tree={work.discussion} expand={props.expandDiscussion} />}
    {work.discussion && !nodeView && (planning || !plan ?
      <DiscussionPath stage={stage} registered={!!plan || !!node.planRevision} key={work.discussion.currentId} tree={work.discussion} expand={props.expandDiscussion} /> :
      <details open={reading?.selected ? true : undefined}><summary>계획 논의 · {work.discussion.nodes[0].title}</summary>
        <DiscussionPath stage={stage} key={work.discussion.currentId} tree={work.discussion} expand={props.expandDiscussion} />
      </details>)}
    {stage === 'confirmed' && !work.discussion && <div className="context-stage">계획 확정 · 구현 요청 대기</div>}
    {resume && !work.discussion && <section className="resume-focus"><strong>{resume.focus}</strong><p>{resume.summary}</p>
      {resume.remaining && <p className="next">남은 결정 · {resume.remaining}</p>}</section>}
    {done && <div className="context-stage">구현 완료</div>}
    {outcome && <ResumeNote {...props} title="달라진 동작" event={outcome} />}
    {done && !outcome && update && <ResumeNote {...props} event={update} title="최근 검증·진행 보고" />}
    {done && !outcome && !nodeView && root && <p className="reason">Main 인계 기록 없음</p>}
    {stage === 'implementing' && update && <ResumeNote {...props} event={update} title="최근 진행" />}
    {(done || stage === 'implementing') && nextCheck && <p className="resume-next">다음 검증 · {nextCheck.name}</p>}
    {plan && !planning && <Progress {...props} plan={plan} />}
    {done && !nodeView && <div className="resume-next"><div>배포 · 별도 확인 필요</div>
      <div>실사용 · {outcome?.usage ?? '별도 확인 필요'}</div>
      {outcome?.remaining && <div>남은 일 · {outcome.remaining}</div>}</div>}
    {planning && !resume && decision && <ResumeNote {...props} event={decision} title="최근 결정" />}
    {!nodeView && !planning && !done && <div className="resume-goal">
      <div className="resume-caption"><strong>{scoped ? '선택한 작업' : root ? '작업 목표' : '담당 작업'}</strong>
        {plan && <span>Rev. {plan.revision} · {plan.status === 'draft' ? '초안' : '확정'}</span>}
      </div>
      <h3>{goal}</h3>
      {!root && !scoped && node.goal && node.goal !== goal && <p className="reason">{node.goal}</p>}
      {!scoped && node.description && node.description !== goal && <details><summary>작업 설명</summary><p>{node.description}</p></details>}
      {!plan && !node.planRevision && <p className="next">메인 에이전트와 대화</p>}
      {node.implementation && node.implementation.planId === plan?.id && node.planStatus === 'draft' &&
        <p className="next">{node.implementation.summary}</p>}
    </div>}
    {(stage === 'implementing' || done) && !!agents.length && <div className="resume-agents">
      {agents.map(n => {
        const requests = progress.open.filter(e=>e.taskId===n.id && visible(e))
        const last = n.lastUpdate && visible(n.lastUpdate) ? n.lastUpdate : undefined
        const live = props.sessions.filter(s=>s.taskId===n.id && s.processStatus==='running')
        const pending = live.find(s => s.agentWait || s.agentState === 'waiting')
        const dependencies = n.waitingFor?.map(id => work.nodes.find(other => other.id === id)?.title).filter(Boolean)
        const checks = work.checks.filter(check => check.taskId === n.id)
        return <details key={n.id} open={!!pending || !!requests.length || n.status === 'blocked'}><summary>{n.tabName ?? n.title} · {({ completed:'완료',blocked:'중단',pending:'대기',in_progress:'진행 중' })[n.status]}</summary>
          {n.worker && <p>{n.worker.role}</p>}
          {n.report && <p>최근 보고 · {n.report.text}</p>}
          {last && <p>{last.summary}</p>}
          {last?.reason && <p className="reason">{last.reason}</p>}
          {!n.report && !last && <p>아직 결과 보고가 없어요.</p>}
          {!!dependencies?.length && <p>선행 작업 대기 · {dependencies.join(', ')}</p>}
          {pending && <p>{pending.agentWait?.kind === 'permission' ? '승인 대기' : '입력·답변 대기'}</p>}
          {!!checks.length && <p>검증 · {checks.filter(c => c.status === 'passed').length}/{checks.length} 통과</p>}
          {requests.map(e=><p key={e.seq}>결정 필요 · {e.summary}</p>)}
          {n.next && n.status !== 'completed' && <p>다음 · {n.next}</p>}
          {live.map(s=><button className="text-action" key={s.id} onClick={()=>props.open(s.id)}>{s.name} 터미널 열기</button>)}
        </details>
      })}
    </div>}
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
    {stage === 'discussion' && update && <ResumeNote {...props} key={update.seq} event={update} title="마지막 진행 기록" />}
    {!planning && !done && decision && <ResumeNote {...props} key={decision.seq} event={decision} title={decision.kind === 'decision' ? '최근 결정' : '최근 해결 사항'} />}
    {showActivity && <>
      <nav className="context-filter" aria-label="Activity type">
        {(['all', 'decisions', 'changes'] as const).filter(f => !nodeView || f !== 'all' || notes.turns.length > 0).map(f => <button key={f} aria-pressed={f === filter}
          onClick={() => setFilter(f)}>{{ all: '대화', decisions: '결정', changes: '변경' }[f]}</button>)}
      </nav>
      {filter === 'all' ?
        <History {...{ work,node,scoped,plan,workspaceId,selected }} key={conversationRef ?? selected?.id}
          conversationRef={conversationRef} after={outcome ? outcome.seq : undefined} /> :
        <>
          {work.truncated && <p className="reason">최근 워크스페이스 활동 150건에서 표시합니다.</p>}
          {!activities.length && <p className="reason">해당 기록이 없어요.</p>}
          {activities.map(event => <Entry key={event.seq} event={event} {...props} />)}
        </>}
    </>}
  </section>
}
