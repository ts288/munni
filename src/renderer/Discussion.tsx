import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { branchRole, discussionBranches, discussionPath, discussionStatus, relatedBranches, requestedWork, type Branch, type Discussion } from '../shared/discussion'

import type { Stage } from '../shared/context-recovery'
import type { Phase, Plan } from '../shared/plan'
import { phaseDiscussion, phaseNeighbors } from './phase-context'
import { Icon } from './icons'

// Browsing is local to the open session, separate from the saved conversation pointer.
export const DiscussionBrowse = createContext<{ selected?: string; choose: (id: string) => void } | null>(null)

function Lines({ items }: { items: string[] }) {
  return <div className="discussion-lines" role="list">{items.map((item, index) =>
    <div role="listitem" key={index}><span aria-hidden="true">- </span><span>{item
      .split(/(`[^`]+`|--[a-z][\w-]*|\bworktree\b|\bPermissionRequest\b)/g)
      .map((s, i) => i % 2 ? <code key={i}>{s.startsWith('`') ? s.slice(1, -1) : s}</code> : s)}</span></div>)}</div>
}

function topicIcon(node: Branch) {
  const role = branchRole(node)
  return role === 'agreement' || role === 'decision' ? 'check' : role === 'question' ? 'context' : 'branch'
}

function Heading({ node, current }: { node: Branch; current: boolean }) {
  return <>
    <span className="discussion-kind"><Icon name={topicIcon(node)} /><span title={node.kind}>{node.kind}</span>{current && <b>현재</b>}<i /></span>
    <strong>{node.caption || node.title}</strong>
  </>
}

function Explanation({ tree, node, compact, overlay }: { tree: Discussion; node: Branch; compact?: boolean; overlay?: boolean }) {
  const changes = tree.history.filter(edit => edit.previous.id === node.id)
  const previousTopics = [...new Set(changes.map(edit => edit.previous.title).filter(t => t !== node.title))]
  const role = branchRole(node)
  const headline = role === 'agreement' || role === 'decision' ? node.title : node.question ?? node.title
  return <div className="discussion-details">
    {(!compact || headline !== node.title) && <strong>{headline}</strong>}
    {node.question && headline !== node.question && <p className="discussion-issue">{node.question}</p>}
    {!compact && !(overlay && node.details.length) && <Lines items={node.summary} />}
    {!!previousTopics.length && <section><h4>앞서 검토한 내용</h4><Lines items={previousTopics.slice(-3)} /></section>}
    {node.details.map((section, index) => <section key={index}>
      <h4>{section.title}</h4><Lines items={section.items} />
    </section>)}
    {!!changes.length && <details><summary>변경 근거와 이전 내용</summary>
      {changes.slice().reverse().map(change => <section key={change.revision}>
        <h4>{new Date(change.at).toLocaleDateString()} · {change.reason}</h4>
        <span>{change.previous.kind} · {change.previous.title}</span>
        <Lines items={change.previous.summary} />
        {change.previous.details.map((d, i) => <div key={i}>{d.title}<Lines items={d.items} /></div>)}
      </section>)}
    </details>}
  </div>
}

function detailLabel(node: Branch, current: boolean) {
  const role = branchRole(node)
  if (role === 'agreement') return '설계 합의'
  if (role === 'decision') return '결정한 내용'
  if (current) return '현재 논의 중'
  if (role === 'alternative') return '검토했던 방안'
  if (role === 'verification') return '확인한 결과'
  return '선택한 가지'
}

function RequestList({ rows, selected, pick, heading = '요청한 작업', order }: {
  rows: ReturnType<typeof requestedWork>; selected: Branch; pick: (id: string) => void
  heading?: string; order?: Branch[]
}) {
  const [collapsed, collapse] = useState(false)
  const [opened, open] = useState<{ request: string; target: string }>()
  if (!rows.length) return null
  const detail = opened?.target === selected.id ? rows.find(r => r.request.id === opened.request) : undefined
  const compact = collapsed || !!detail
  function follow(request: Branch, target: Branch) {
    collapse(false)
    open({ request: request.id, target: target.id })
    pick(target.id)
  }
  return <section className="discussion-requests" aria-label={heading}>
    <header>{heading}
      <button type="button" className="text-action" aria-expanded={!compact}
        onClick={() => { collapse(!compact); open(undefined) }}>{compact ? '전체 목록' : '접기'}</button>
    </header>
    {rows.map(({ request, links, active }, i) => {
      const expanded = detail?.request === request
      if (compact && !active && !expanded) return null
      return <button key={request.id} type="button" className="discussion-request"
        aria-expanded={expanded} aria-pressed={active} title={request.title}
        onClick={() => {
          if (expanded) return open(undefined)
          const target = links.find(n => n.id === selected.id) ?? links[0] ?? selected
          follow(request, target)
        }}>
        <span aria-hidden="true">{(order?.indexOf(request) ?? i) + 1}</span><span>{request.title}</span>{active && <i />}
      </button>
    })}
    {detail && <div className="discussion-request-detail" key={detail.request.id}>
      <details open={!detail.links.length || detail.request.summary.length <= 2}>
        <summary>처음 요청한 내용</summary>
        <Lines items={detail.request.summary} />
        {detail.request.details.map((d, i) => <section key={i}><h4>{d.title}</h4><Lines items={d.items} /></section>)}
      </details>
      {!detail.links.length && <small>아직 연결된 논의가 없어요.</small>}
      {detail.links.length > 1 && <div role="group" aria-label="관련 논의">
        {detail.links.map(n => <button type="button" key={n.id} aria-pressed={n.id === selected.id}
          onClick={() => follow(detail.request, n)}>{n.caption || n.title}</button>)}
      </div>}
    </div>}
  </section>
}

function Trail({ nodes, selected, current, pick, overview, legacy }: {
  nodes: Branch[]; selected: Branch; current: Branch; pick: (id: string) => void; overview?: boolean; legacy?: boolean
}) {
  return <nav aria-label={nodes.at(-1) === current ? '현재 논의까지 이어진 경로' : '선택한 가지까지 이어진 경로'}>
    {nodes.map((node, level) => {
      let { title, summary } = node
      if (!node.parentId) title = '작업 배경'
      else if (legacy) {
        // Older agreements already show their title and full summary in the scope.
        title = node.caption || '작업 의도 확정'
        summary = node.mapSummary ? [node.mapSummary] : []
      } else if (overview && node.caption) title = node.caption
      return <button type="button" key={node.id} style={{ marginLeft: level + 'em' }}
        aria-current={node === current ? 'step' : undefined} aria-pressed={selected === node} onClick={() => pick(node.id)}>
        <span className="discussion-kind"><strong>{title}</strong>{node === current && <b>현재</b>}<i /></span>
        {!!summary.length && <Lines items={summary} />}
      </button>
    })}
  </nav>
}

export function DiscussionPath({ tree, expand, stage = 'planning', registered }: {
  tree: Discussion; expand?: (id: string) => void; stage?: Stage; registered?: boolean
}) {
  const current = tree.nodes.find(n => n.id === tree.currentId)!
  const goal = tree.nodes[0]
  const browse = useContext(DiscussionBrowse)
  const [choice, choose] = useState<string>()
  const selected = tree.nodes.find(n => n.id === (browse?.selected ?? choice)) ?? current
  const here = current.id === selected.id
  // Reading the background of the current agreement changes the selection,
  // not the two endpoints of the trail.
  const end = selected === goal && branchRole(current) === 'agreement' ? current : selected
  const overview = branchRole(end) === 'agreement'
  const agreement = branchRole(selected) === 'agreement'
  const path = discussionPath(tree, end.id).slice(-4)
  const requests = useMemo(() => requestedWork(tree, selected), [tree, selected])
  const related = relatedBranches(tree, selected).filter(n => n.id !== end.id)
  const panel = useRef<HTMLElement>(null)
  const status = stage === 'planning' ? (registered ? '계획 초안' : discussionStatus(current)) : stage === 'review' ? '계획 검토 중'
    : stage === 'confirmed' ? '계획 확정 · 구현 요청 대기' : '계획 논의'
  const pick = (id: string) => (browse?.choose ?? choose)(id)
  const last = useRef(selected.id)
  useLayoutEffect(() => {
    if (last.current !== selected.id) panel.current?.scrollIntoView({ block: 'start' })
    last.current = selected.id
  }, [selected.id])
  const topics = agreement && !!selected.relatedIds?.length && related.every(n => branchRole(n) === 'decision')
  const trail = overview ? path : path.filter(n => n !== goal)
  const goalSelected = overview ? undefined : selected === goal
  const links = !!related.length && <section className={topics ? 'discussion-scope' : 'discussion-related'}>
    {!topics && <h4>{selected.relatedIds?.length && (agreement || branchRole(selected) === 'decision') ? '결정 근거' : '함께 논의한 내용'}</h4>}
    {related.map(n => <button type="button" key={n.id} onClick={() => pick(n.id)}>
      <Icon name={topicIcon(n)} /><span>{n.caption ?? n.title}
        {topics && <Lines items={n.summary} />}</span> ›</button>)}
  </section>
  const full = <button type="button" className="text-action" onClick={() => expand?.(selected.id)}>
    <Icon name="expand" />전체 보기</button>
  const hasDetail = !!selected.question || !!selected.details.length ||
    tree.history.some(edit => edit.previous.id === selected.id)
  return <section className="discussion-path" ref={panel}>
    <div className="discussion-status" data-planning={stage === 'planning' && branchRole(current) !== 'agreement'}>{status}</div>
    <h3><button type="button" aria-label={'최종 목표 · ' + goal.title} aria-pressed={goalSelected}
      onClick={() => pick(goal.id)}>{goal.title}{current === goal && <b>현재</b>}{goalSelected && <i />}</button></h3>
    <RequestList rows={requests} selected={selected} pick={pick} />
    {!here && <div className="discussion-return">
      <span>현재 · {current.caption || current.title}</span>
      <button type="button" className="text-action" onClick={() => pick(current.id)}>현재 위치로</button>
    </div>}
    <header>논의 흐름{full}</header>
    {!overview && path[0] === goal && !requests.some(row => row.active) && <Lines items={goal.summary} />}
    <Trail nodes={trail} selected={selected} current={current} pick={pick} overview={overview} legacy={agreement && !topics} />
    {agreement ? <>
      <header className="discussion-focus" data-role="agreement">
        <Icon name="check" />확정한 작업 범위
      </header>
      {topics && links}
      <Explanation tree={tree} node={selected} compact={topics} />
      {!topics && links}
    </> : <>
      {hasDetail && <header className="discussion-focus" data-role={branchRole(selected)}>
        <Icon name={here ? 'focus' : topicIcon(selected)} />{detailLabel(selected, here)}
      </header>}
      {hasDetail && <Explanation tree={tree} node={selected} compact />}
      {links}
    </>}
  </section>
}

function PhaseTrail({ tree, plan, phases, expand }: {
  tree: Discussion; plan: Plan; phases: Phase[]; expand?: (id: string) => void
}) {
  const scope = useMemo(() => phaseDiscussion(tree, plan, phases), [tree, plan, phases])
  const browse = useContext(DiscussionBrowse)
  const [choice, choose] = useState<string>()
  if (!scope) return null
  const { branches, requests, related, suggested } = scope
  const current = tree.nodes.find(n => n.id === tree.currentId)!
  const pick = browse?.choose ?? choose
  // A request can open evidence outside the representative topic's parent
  // chain. Its ancestors must stay selectable without becoming topic buttons.
  const paths = [...new Set([...branches, ...related])].map(n => discussionPath(tree, n.id).slice(1))
  const focused = browse?.selected ?? choice
  const target = tree.nodes.find(n => n.id === focused)
  const path = paths.find(nodes => nodes.at(-1) === target) ??
    paths.find(nodes => target && nodes.slice(-4).includes(target)) ?? paths[0]
  const selected = target && path?.includes(target) ? target : path?.at(-1)
  const all = requestedWork(tree, selected ?? current)
  const rows = all.filter(row => requests.includes(row.request)).map(row => ({
    ...row, links: row.links.filter(n => related.has(n)), active: !!selected && row.active,
  }))
  return <>
    {!!rows.length && <RequestList heading={suggested ? '관련 요청 후보' : '관련 요청'} order={all.map(r => r.request)}
      rows={rows} selected={selected ?? current} pick={pick} />}
    <header>논의 흐름{expand && <button type="button" className="text-action" onClick={() => expand(selected?.id ?? current.id)}>
      <Icon name="expand" />전체 보기</button>}</header>
    {suggested && <p className="reason">이 단계에 저장된 연결이 없어 계획과 표현이 비슷한 논의를 표시했어요.</p>}
    {!selected ? <p className="reason">이 단계에 연결된 논의가 없어요.</p> : <>
      {branches.length > 1 && <div className="phase-topics" role="group" aria-label="이 작업의 논의">
        {branches.map((n, i) => <button key={n.id} type="button" aria-pressed={paths[i].includes(selected)}
          onClick={() => pick(n.id)}>{n.caption || n.title}</button>)}
      </div>}
      {branches[0] !== selected && <button className="text-action" type="button" onClick={() => pick(branches[0].id)}>
        {branches[0] === current ? '현재 위치로' : '대표 논의로 돌아가기'}</button>}
      <Trail nodes={path.slice(-4)} selected={selected} current={current} pick={pick} />
      {(selected.question || !!selected.details.length || tree.history.some(e => e.previous.id === selected.id)) &&
        <details className="phase-evidence" key={selected.id}><summary>{detailLabel(selected, selected === current)} · 상세 보기</summary>
          <Explanation tree={tree} node={selected} compact />
        </details>}
    </>}
  </>
}

export function PhaseContext({ title, summary, plan, phases, tree, expand }: {
  title: string; summary?: string; plan: Plan; phases: Phase[]; tree?: Discussion; expand?: (id: string) => void
}) {
  const { before, after } = phaseNeighbors(plan, phases)
  const background = summary || (phases.length === 1 && phases[0].summary)
  return <section className="discussion-path phase-context">
    <h3>{title}</h3>
    {background && background !== title && <Lines items={background.split(/(?<=\.)\s+|\n+/).filter(Boolean)} />}
    {phases.length > 1 && <details><summary>포함된 작업</summary><Lines items={phases.map(p => p.title)} /></details>}
    {!!before.length && <><header>선행 작업</header><Lines items={before.map(p => p.title)} /></>}
    {!!after.length && <><header>이 결과가 필요한 작업</header><Lines items={after.map(p => p.title)} /></>}
    {tree && <PhaseTrail tree={tree} plan={plan} phases={phases} expand={expand} />}
  </section>
}

const width = 248, strideX = width + 70
type Point = { x: number; y: number }
type Position = Point & { node: Branch; children: boolean }

// Keep the real nodes and IDs. A dotted edge in the overview skips intermediate
// checks, never implying the agreement was caused by the last detailed check.
export function outlineBranches(nodes: Branch[], current: string, initial: string) {
  const root = nodes[0]
  const agreement = nodes.find(node => node.id === current && branchRole(node) === 'agreement')
  const topics = new Set(agreement?.relatedIds)
  const visible = new Map<string, string>()
  const outline: Branch[] = []
  for (const node of nodes) {
    const parentId = node.parentId && visible.get(node.parentId)
    const keep = node === root || node.id === initial || node.id === current ||
      (topics.size ? topics.has(node.id) : node.parentId === root.id || branchRole(node) === 'decision')
    if (keep) outline.push(parentId && node.parentId !== parentId ? { ...node, parentId } : node)
    visible.set(node.id, keep ? node.id : parentId!)
  }
  return outline
}

// The server guarantees parent-first order. Allocate leaf rows in display
// order, then center each parent between its first and last visible children.
export function branchLayout(nodes: Branch[], folded: Set<string>, height = 126) {
  const strideY = height + 20
  const children = Map.groupBy(nodes, node => node.parentId)
  // Later edits may append topic summaries after the original agreement.
  // Only sort siblings for display. The saved order and ancestry stay intact.
  const agreement = nodes.findLast(n => n.parentId === nodes[0].id && branchRole(n) === 'agreement')
  if (agreement?.relatedIds?.length) {
    const rank = new Map(agreement.relatedIds.map((id, i) => [id, i]))
    rank.set(agreement.id, rank.size)
    children.get(nodes[0].id)?.sort((a, b) => (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1))
  }
  const positions = new Map<string, Position>()
  let rows = 0, columns = 0
  // A long discussion can exceed the JS call stack even within the storage limit.
  const stack = [{ node: nodes[0], depth: 0, visited: false }]
  while (stack.length) {
    const frame = stack.at(-1)!
    const { node, depth } = frame
    const branches = children.get(node.id)
    const visible = folded.has(node.id) ? undefined : branches
    if (visible && !frame.visited) {
      frame.visited = true
      for (let i = visible.length - 1; i >= 0; i--)
        stack.push({ node: visible[i], depth: depth + 1, visited: false })
      continue
    }
    stack.pop()
    const y = visible ? (positions.get(visible[0].id)!.y + positions.get(visible.at(-1)!.id)!.y) / 2 : rows++ * strideY
    columns = Math.max(columns, depth + 1)
    positions.set(node.id, { node, x: depth * strideX, y, children: !!branches })
  }
  return { positions, width: (columns - 1) * strideX + width, height: (rows - 1) * strideY + height }
}

export function quoteBranch(node: Branch) {
  // A PTY may not support bracketed paste. Never include control characters or Enter.
  return (node.question || node.title).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').trim()
}

type Camera = Point & { scale: number }
type Size = { width: number; height: number }
export function fitScale(size: Size, layout: Size) {
  return Math.min(1, Math.max(1, size.width - 48) / layout.width, Math.max(1, size.height - 48) / layout.height)
}

export function DiscussionMap({ tree, initial, close, quote }: {
  tree: Discussion; initial: string; close: () => void; quote: (text: string) => boolean
}) {
  const all = useMemo(() => discussionBranches(tree), [tree.nodes])
  const [overview, setOverview] = useState(all.length > 14)
  const [focusId, focusOn] = useState(initial)
  const summary = useMemo(() => outlineBranches(all, tree.currentId, focusId), [all, tree.currentId, focusId])
  const nodes = overview ? summary : all
  const height = overview ? 82 : 126
  const [folded, fold] = useState(new Set<string>())
  const layout = useMemo(() => branchLayout(nodes, folded, height), [nodes, folded, height])
  const skipped = useMemo(() => {
    const original = new Set(all)
    return new Set(nodes.filter(node => !original.has(node)).map(node => node.id))
  }, [nodes, all])
  const path = new Set(discussionPath(tree).map(n => n.id))
  const browse = useContext(DiscussionBrowse)
  const [selected, selectLocal] = useState(initial)
  function select(id: string) {
    selectLocal(id)
    browse?.choose(id)
  }
  const [open, show] = useState(false)
  const [error, warn] = useState(false)
  const [camera, move] = useState<Camera | 'fit'>()
  const [size, resize] = useState({ width: 0, height: 0 })
  const area = useRef<HTMLDivElement>(null)
  const drag = useRef<(Point & { pointer: number; camera: Camera }) | null>(null)
  const fit = fitScale(size, layout)
  function zoomAt(camera: Camera, point: Point, factor: number) {
    const scale = Math.max(Math.min(.01, fit), Math.min(2.5, camera.scale * factor))
    return { scale, x: point.x - (point.x - camera.x) * scale / camera.scale,
      y: point.y - (point.y - camera.y) * scale / camera.scale }
  }
  // Keep the opening branch legible on long paths. Fit the entire graph only on request.
  const focus = layout.positions.get(focusId) ?? layout.positions.get(tree.currentId) ?? layout.positions.get(tree.nodes[0].id)!
  const scale = camera === 'fit' ? fit : Math.max(overview ? .72 : .9, fit)
  function offset(space: number, extent: number, position: number) {
    const free = space - extent * scale
    if (free >= 0) return free / 2
    return Math.max(free - 24, Math.min(24, space / 2 - position * scale))
  }
  const view = camera && camera !== 'fit' ? camera : {
    scale, x: offset(size.width, layout.width, focus.x + width / 2),
    y: offset(size.height, layout.height, focus.y + height / 2),
  }
  const center = { x: size.width / 2, y: size.height / 2 }
  const anchor = open && layout.positions.get(selected)
  const density = view.scale < .58 ? 'titles' : overview || view.scale < .86 ? 'topics' : 'details'
  const overlay = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = area.current!
    const measure = () => resize({ width: el.clientWidth, height: el.clientHeight })
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    measure()
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    const el = area.current!
    function wheel(e: WheelEvent) {
      if (overlay.current?.contains(e.target as Node)) return
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      move(prev => zoomAt(!prev || prev === 'fit' ? view : prev, { x: e.clientX - rect.left, y: e.clientY - rect.top },
        Math.exp(-Math.sign(e.deltaY) * Math.min(.22, Math.abs(e.deltaY) / 220))))
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [view, fit])
  useLayoutEffect(() => {
    if (!anchor || !overlay.current) return
    const el = overlay.current
    const position = () => {
      const x = view.x + (anchor.x + width / 2) * view.scale
      const top = view.y + anchor.y * view.scale
      const below = top + height * view.scale + 10
      const clamp = (n: number, max: number) => Math.max(8, Math.min(n, max - 8))
      el.style.left = clamp(x - el.offsetWidth / 2, size.width - el.offsetWidth) + 'px'
      el.style.top = clamp(top > el.offsetHeight + 18 ? top - el.offsetHeight - 10 : below, size.height - el.offsetHeight) + 'px'
    }
    const observer = new ResizeObserver(position)
    observer.observe(el)
    position()
    return () => observer.disconnect()
  }, [anchor, view, size])

  function toggleFold(id: string) {
    const next = new Set(folded)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    const positions = branchLayout(nodes, next, height).positions
    // A fold changes the row of its parent. Keep that button under the pointer.
    if (camera !== 'fit') {
      const dy = layout.positions.get(id)!.y - positions.get(id)!.y
      move({ ...view, y: view.y + dy * view.scale })
    }
    if (!positions.has(selected)) select(id)
    fold(next)
    show(false)
  }

  function display(short: boolean, id = selected) {
    focusOn(id)
    setOverview(short)
    fold(new Set())
    move(undefined)
    select(id)
    show(false)
  }

  function locate() {
    const next = new Set([...folded].filter(id => !path.has(id)))
    fold(next)
    const p = branchLayout(nodes, next, height).positions.get(tree.currentId)!
    const scale = Math.max(.8, view.scale)
    move({ x: center.x - (p.x + width / 2) * scale, y: center.y - (p.y + height / 2) * scale, scale })
    select(tree.currentId)
    show(false)
  }

  return <section className="discussion-map" aria-label="논의 흐름" onKeyDown={e => {
    if (e.key === 'Escape') open ? show(false) : close()
  }}>
    <header>
      <button onClick={close}>← 돌아가기</button><strong>논의 흐름</strong>
      <button onClick={locate}>현재 위치</button>
      <button aria-pressed={overview} onClick={() => display(true)}>주요 주제</button>
      <button aria-pressed={!overview && !folded.size} onClick={() => display(false)}>모두 펼치기</button>
      <button aria-label="지도 축소" onClick={() => move(zoomAt(view, center, .8))}>−</button>
      <button title="100%" onClick={() => move(zoomAt(view, center, 1 / view.scale))}>{view.scale < .01 ? '<1' : Math.round(view.scale * 100)}%</button>
      <button aria-label="지도 확대" onClick={() => move(zoomAt(view, center, 1.25))}>＋</button>
      <button onClick={() => move('fit')}>전체 맞춤</button>
    </header>
    <div ref={area} className="discussion-viewport" aria-label="논의 마인드맵"
      onPointerDown={e => {
        if (e.button !== 0 || (e.target as Element).closest('button,.discussion-overlay')) return
        show(false)
        drag.current = { pointer: e.pointerId, camera: view, x: e.clientX, y: e.clientY }
        e.currentTarget.setPointerCapture(e.pointerId)
      }} onPointerMove={e => {
        const start = drag.current
        if (start?.pointer === e.pointerId) move({ scale: start.camera.scale,
          x: start.camera.x + e.clientX - start.x, y: start.camera.y + e.clientY - start.y })
      }} onLostPointerCapture={() => { drag.current = null }}>
      <div className="discussion-canvas" data-density={density} style={{ width: layout.width, height: layout.height,
        fontSize: Math.min(31, Math.max(14, 12 / view.scale)),
        transform: 'translate(' + view.x + 'px,' + view.y + 'px) scale(' + view.scale + ')' }}>
        <svg width={layout.width} height={layout.height} aria-hidden>
          {[...layout.positions.values()].map(({ node, x, y }) => {
            const p = node.parentId && layout.positions.get(node.parentId)
            if (!p) return null
            const start = p.y + height / 2, end = y + height / 2
            return <path key={node.id} data-path={path.has(node.id)} strokeDasharray={skipped.has(node.id) ? '5 5' : undefined}
              d={`M${p.x + width} ${start} C${x - 30} ${start} ${x - 40} ${end} ${x} ${end}`} />
          })}
        </svg>
        {[...layout.positions.values()].reverse().map(({ node, x, y, children }) =>
          <div key={node.id} className="discussion-node" data-role={branchRole(node)} data-path={path.has(node.id)} style={{ left: x, top: y, width, height }}>
            <button aria-pressed={node.id === selected} title={node.title} onClick={() => { select(node.id); warn(false); show(true) }}>
              <Heading node={node} current={tree.currentId === node.id} />
              <span>{node.mapSummary || node.summary[0]}</span>
            </button>
            {children && <button className="discussion-fold" aria-expanded={!folded.has(node.id)}
              aria-label={node.title + ' 하위 가지 ' + (folded.has(node.id) ? '펼치기' : '접기')}
              onClick={() => toggleFold(node.id)}>{folded.has(node.id) ? '+' : '−'}</button>}
          </div>)}
      </div>
      {anchor && <div ref={overlay} key={selected} className="discussion-overlay" role="region" aria-label="가지 설명">
        <header><Icon name={topicIcon(anchor.node)} />{anchor.node.kind}
          {anchor.node.caption && <span>{anchor.node.caption}</span>}
          <button aria-label="가지 설명 닫기" onClick={() => show(false)}>✕</button></header>
        <div className="discussion-overlay-scroll">
          {(branchRole(anchor.node) === 'agreement' || !!anchor.node.relatedIds?.length) && <section className="discussion-related">
            <h4>{branchRole(anchor.node) === 'agreement' ? '확정한 작업 범위' :
              branchRole(anchor.node) === 'decision' ? '결정 근거' : '함께 논의한 내용'}</h4>
            {relatedBranches(tree, anchor.node).map(topic => <button key={topic.id}
              onClick={() => { display(false, topic.id); warn(false); show(true) }}>
              <Icon name={topicIcon(topic)} /><span>{topic.caption || topic.title}</span> ›</button>)}
          </section>}
          <Explanation tree={tree} node={anchor.node} overlay />
        </div>
        {overview && <button className="text-action" onClick={() => display(false)}>논의 과정 보기</button>}
        {error && <p role="alert">현재 작업의 입력 가능한 터미널을 확인해 주세요.</p>}
        <button className="text-action" onClick={() => warn(!quote(quoteBranch(anchor.node)))}>터미널에 인용</button>
      </div>}
    </div>
    <footer>━ 현재 논의　● 선택한 가지{skipped.size > 0 && '　┄ 중간 과정 생략'}<span>드래그로 이동 · 휠로 확대 및 축소</span></footer>
  </section>
}
