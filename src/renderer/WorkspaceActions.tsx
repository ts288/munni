import { useEffect, useState } from 'react'
import type { Plan } from '../shared/plan'
import type { TerminalSession } from '../shared/types'
import type { Activity, Work, WorkNode } from '../shared/work'
import { EvidenceView } from './Activity'
import { Icon } from './icons'
import { useRequestPanes } from './AgentRequest'
import { sessionState } from './workspace'

const kinds = { question: '답변 대기', permission: '권한 승인 대기', auth: '로그인 대기', input: '입력 대기' }

type Action = {
  id: string
  title: string
  label: string
  at?: number
  event?: Activity
  sessionId?: string
  planId?: string
  waiting?: boolean
}

function agentName(live: TerminalSession[], node?: WorkNode, session?: TerminalSession) {
  const name = node?.tabName ?? node?.title
  if (!session) return name || '터미널'
  const peers = live.filter(s => s.taskId === session.taskId && s.id !== session.id)
  const provider = session.agent && (session.agent === 'codex' ? 'Codex' : 'Claude Code')
  const tab = !name || peers.length || !/^\d+$/.test(session.name) ? session.name : undefined
  const pane = peers.some(s => s.name === session.name && s.agent === session.agent)
    ? session.paneId.slice(0, 6) : undefined
  return [...new Set([name, tab, provider, pane].filter(Boolean))].join(' · ')
}

// Scope by workspace membership first. A task may have multiple terminals,
// and an old session ID must never silently redirect to a different agent.
export function workspaceActions(works: Work[], sessions: TerminalSession[], all: TerminalSession[], plan?: Plan | null,
  workspaceId?: string, visibleRequests?: ReadonlySet<string>) {
  const live = sessions.filter(s => s.processStatus === 'running')
  const nodes = new Map(works.flatMap(w => w.nodes.map(n => [n.id, n] as const)))
  const items: Action[] = []
  const covered = new Set<string>()
  const other = all.filter(s => !sessions.some(local => local.id === s.id))
  const owner = (e: Activity) => {
    const candidates = live.filter(s => s.taskId === e.taskId &&
      (!e.conversationRef || e.conversationRef === s.conversationRef))
    if (e.sessionId) return candidates.find(s => s.id === e.sessionId)
    return candidates.length === 1 ? candidates[0] : undefined
  }
  function elsewhere(e: Activity) {
    if (workspaceId && e.workspaceId && e.workspaceId !== workspaceId) return true
    if (e.sessionId && other.some(s => s.id === e.sessionId)) return true
    return !sessions.some(s => s.taskId === e.taskId) && other.some(s => s.taskId === e.taskId)
  }
  for (const work of works) {
    for (const e of work.open) {
      if (elsewhere(e)) continue
      const session = owner(e)
      if (session) covered.add(session.id)
      items.push({ id: 'open-' + e.seq, title: agentName(live, nodes.get(e.taskId), session),
        label: e.kind === 'approval' ? '승인 대기' : '답변 대기', event: e,
        sessionId: session?.id, at: e.at, waiting: true })
    }
  }
  for (const s of live) {
    if (!s.agent || sessionState(s) !== 'waiting' || covered.has(s.id) || visibleRequests?.has(s.paneId)) continue
    items.push({ id: 'wait-' + s.id, title: agentName(live, s.taskId ? nodes.get(s.taskId) : undefined, s),
      label: kinds[s.agentWait?.kind ?? 'input'], sessionId: s.id, at: s.agentWait?.since, waiting: true })
  }
  for (const work of works) {
    const latest = new Map((work.conversations ?? work.events)
      .filter(e => (e.kind === 'turn' || e.kind === 'discussion') && !elsewhere(e) &&
        (!e.conversationRef || owner(e))).map(e => [e.taskId, e]))
    for (const node of work.nodes) {
      const turn = latest.get(node.id)
      const root = node.id === work.rootId
      const current = plan?.taskId === node.id ? plan : undefined
      const boundary = node.planBoundary ?? current?.confirmedAt ?? current?.history?.at(-1)?.at
      const draft = root && node.planStatus === 'draft' && !node.implementation
      // Turn actions are temporary reminders. Open questions and approvals
      // above have their own explicit resolution and survive plan transitions.
      if (turn?.action && !elsewhere(turn) && (!boundary || turn.at >= boundary) &&
          (!node.implementation || turn.seq > node.implementation.seq) &&
          !work.open.some(e => !elsewhere(e) && e.taskId === node.id && e.summary === turn.action &&
            (!e.conversationRef || e.conversationRef === turn.conversationRef))) {
        const session = owner(turn)
        items.push({ id: 'turn-' + turn.seq, title: node.title, label: draft ? '계획 검토' : '확인할 일',
          event: turn, sessionId: draft ? undefined : session?.id, planId: draft ? node.id : undefined, at: turn.at })
      } else if (draft) {
        items.push({ id: 'review-' + node.id, title: node.title, label: '계획 검토 · Rev. ' + node.planRevision,
          planId: node.id, at: boundary })
      }
    }
  }
  return items.sort((a, b) => Number(!!b.waiting) - Number(!!a.waiting) || (a.at ?? Infinity) - (b.at ?? Infinity))
}

function elapsed(at: number, now: number) {
  const minutes = Math.floor((now - at) / 60000)
  if (minutes < 1) return '방금'
  if (minutes < 60) return minutes + '분 전'
  if (minutes < 1440) return Math.floor(minutes / 60) + '시간 전'
  return Math.floor(minutes / 1440) + '일 전'
}

export function WorkspaceActions({ works, sessions, all, plan, open, review, workspaceId, compact }: {
  compact?: boolean
  workspaceId?: string
  works: Work[]; sessions: TerminalSession[]; all: TerminalSession[]; plan?: Plan | null
  open: (id: string) => void; review: (id: string) => void
}) {
  const requests = workspaceActions(works, sessions, all, plan, workspaceId, useRequestPanes())
  const groups = new Map<string,Action[]>()
  for (const r of requests) {
    const key = r.waiting && r.sessionId ? r.sessionId : r.id
    const group = groups.get(key) ?? []
    group.push(r)
    groups.set(key,group)
  }
  const items = [...groups.values()]
  const people = items.filter(([item]) => item.waiting && item.sessionId).length
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!items.length) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 30000)
    return () => clearInterval(timer)
  }, [items.length])
  if (!items.length) return compact ? null : <div className="attention-empty" role="status">내가 할 일 <span>지금은 없어요</span></div>
  return <section className="workspace-attention" aria-label="워크스페이스 전체 요청">
    <h3 aria-live="polite">내가 할 일 {!compact && <b>{requests.length}건</b>}{!compact && people > 0 && <span>{people}명 대기</span>}</h3>
    <ul>{items.map(([item,...rest]) => {
      const { sessionId, planId, event } = item
      const text = event?.action ?? event?.summary
      const content = <>
        <span className="attention-title">{item.title}</span>
        <span className="attention-meta">{item.label}
          {item.at && <time title={new Date(item.at).toLocaleString()}>{elapsed(item.at, now)}</time>}
        </span>
        {text && <span className="attention-body">{text}</span>}
        {event?.reason && <span className="attention-body">{event.reason}</span>}
        {rest.map(r => <span className="attention-body" key={r.id}>{r.label} · {r.event?.summary}</span>)}
      </>
      return <li key={item.id} className={item.waiting ? 'needs-reply' : undefined}>
        {sessionId || planId ? <button type="button" className="attention-row"
          title={sessionId ? '이 터미널로 이동' : '트리에서 계획 보기'}
          onClick={() => sessionId ? open(sessionId) : review(planId!)}>
          {content}<Icon name="expand" size={14} />
        </button> : <div className="attention-row">{content}</div>}
        {event?.hasEvidence && <EvidenceView event={event} />}
        {rest.map(r=>r.event?.hasEvidence && <EvidenceView event={r.event} key={r.id} />)}
      </li>
    })}</ul>
  </section>
}
