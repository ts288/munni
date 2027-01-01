import { DiagramPath } from './DiagramPath'
import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { parseFlows, type Comparison, type Graph, type Pipeline } from '../shared/plan-flow'
import { fitsDiagram, layoutFlows, type Diagram } from './flow-layout'
import { legacyFlows } from './legacy-flow'

const markers = new Map([['[+]', 'added'], ['[~]', 'changed']])

// JetBrains Mono supplies the lines and ASCII. Reserve two of its cells per
// Korean/CJK character even when the OS substitutes a proportional font.
const tokens = /(\[[+~-]\]|[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff01-\uff60]+)/gu

function Flowchart({ label, source }: { label: string; source: string }) {
  if (source.trimStart().startsWith('@diagram ')) return <details className="flowchart" open>
    <summary>{label}</summary>
    <pre className="diagram-source" aria-label={label} tabIndex={0}>{source}</pre>
  </details>
  return <details className="flowchart" open>
    <summary>{label}</summary>
    <pre aria-label={label} tabIndex={0}>{source.split(tokens).map((part, i) => {
      if (i % 2 === 0) return part
      const marker = markers.get(part)
      return marker
        ? <span key={i} className={marker}>{part}</span>
        : <span key={i} className="flow-wide" style={{ width: part.length * 2 + 'ch' }}>{part}</span>
    })}</pre>
  </details>
}

function Source({ asIs, toBe }: Pipeline) {
  return <div className="flow-pair">
    <Flowchart label="AS-IS · 현재 코드" source={asIs.replace(/\[[+~-]\]/gu, '   ')} />
    <Flowchart label="TO-BE · 변경 계획" source={toBe} />
  </div>
}

const changes = { added: ['+', '추가'], changed: ['~', '변경'] }

function Lines({ lines, height, offset = 0, className }: { lines: string[]; height: number; offset?: number; className?: string }) {
  return <text textAnchor="middle" className={className}>
    {lines.map((line, i) => <tspan x={0} y={offset + (i - (lines.length - 1) / 2) * height}
      dominantBaseline="central" key={i}>{line}</tspan>)}
  </text>
}

function StepInfo({ step, anchor, close }: { step: Diagram['steps'][number]; anchor: SVGGElement; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const info = ref.current!
    info.showPopover()
    const box = anchor.getBoundingClientRect()
    const x = box.left + (box.width - info.offsetWidth) / 2
    const y = box.bottom + 8 + info.offsetHeight < window.innerHeight
      ? box.bottom + 8 : box.top - info.offsetHeight - 8
    info.style.left = Math.max(8, Math.min(x, window.innerWidth - info.offsetWidth - 8)) + 'px'
    info.style.top = Math.max(8, y) + 'px'
    // Focusing an offscreen node can queue a scroll before the popover
    // opens. Close only if its anchor actually moved after positioning.
    const dismiss = (event: Event) => {
      const current = anchor.getBoundingClientRect()
      if (event.type === 'resize' || current.top !== box.top || current.left !== box.left) info.hidePopover()
    }
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    return () => {
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [anchor])
  return <div ref={ref} popover="auto" className="flow-info" onToggle={event => {
    if (event.newState === 'closed') close()
  }} role="dialog" aria-label={step.node.name}>
    <button type="button" aria-label="상세 닫기" onClick={() => {
      ref.current?.hidePopover()
      anchor.focus({ preventScroll: true })
    }}>×</button>
    <strong>{step.node.name}</strong>
    {step.node.details?.map((detail, i) => <div key={i}>{detail}</div>)}
  </div>
}

function Step({ step, inspect }: { step: Diagram['steps'][number]; inspect: (anchor: SVGGElement) => void }) {
  const { node, x, y, lines } = step
  const change = node.change && node.change !== 'kept' && changes[node.change]
  const w = step.width / 2, h = step.height / 2
  const { decision, subtitle, fields, fieldHeight } = step
  const fieldLeft = decision ? -w / 2 + 5 : -w + 12
  const divider = fields.length ? fields[0].y - fields[0].height / 2 - 6 : 0
  const description = node.fields?.map(f => f.text + (f.change && f.change !== 'kept' ? ' ' + changes[f.change][1] : ''))
  const interactive = !!node.details?.length
  return <g className={'flow-step ' + (node.change ?? '')} data-step={step.id} transform={`translate(${x} ${y})`}
    role={interactive ? 'button' : undefined} tabIndex={interactive ? 0 : undefined}
    aria-haspopup={interactive ? 'dialog' : undefined}
    aria-label={interactive ? [node.name, node.subtitle, change && change[1], ...(description ?? [])].filter(Boolean).join(' · ') + ' 상세' : undefined}
    onClick={interactive ? e => inspect(e.currentTarget) : undefined}
    onKeyDown={interactive ? e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        inspect(e.currentTarget)
      }
    } : undefined}>
    <title>{node.name}</title>
    {decision ? <polygon className="flow-shape" points={`0,${-h} ${w},0 0,${h} ${-w},0`} /> :
      <rect className="flow-shape" x={-w} y={-h} width={step.width} height={step.height} rx="6" />}
    <Lines lines={lines} height={18} offset={-(fieldHeight + (subtitle ? subtitle.height + 3 : 0)) / 2} />
    {subtitle && <Lines className="flow-subtitle" lines={subtitle.lines} height={17}
      offset={(lines.length * 18 + 3 - fieldHeight) / 2} />}
    {fields.length > 0 && <line className="flow-divider" x1={fieldLeft} x2={-fieldLeft} y1={divider} y2={divider} />}
    {fields.map((field, i) => <text className="flow-field" data-change={field.change} key={i}>
      {field.lines.map((line, j) => <tspan key={j} x={fieldLeft}
        y={field.y + (j - (field.lines.length - 1) / 2) * 17} dominantBaseline="central">{line}</tspan>)}
    </text>)}
    {change && <g className="flow-mark" aria-label={change[1]}
      transform={decision ? `translate(${w / 2} ${-h / 2})` : `translate(${w - 3} ${-h + 3})`}>
      <circle r="8" />
      <text textAnchor="middle" dominantBaseline="central">{change[0]}</text>
    </g>}
  </g>
}

function Route({ label, diagram }: { label: string; diagram: Diagram }) {
  const id = useId()
  const { width, height, steps, edges, frames } = diagram
  const arrows = new Set(edges.map(e => e.change && e.change !== 'kept' ? e.change : ''))
  arrows.add('')
  const [info, inspect] = useState<{ step: Diagram['steps'][number]; anchor: SVGGElement }>()
  const interactive = steps.some(s => s.node.details?.length)
  return <div className="flow-scroll">
    <svg className="flow-diagram" viewBox={`0 0 ${width} ${height}`} width={width} height={height}
      role={interactive ? 'group' : 'img'} aria-label={label}>
      <defs>
        {[...arrows].map(status => <marker key={status} id={id + status} markerUnits="userSpaceOnUse"
          markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
          <path d="M0 0L8 4L0 8Z" fill={status === 'added' ? 'var(--green)' : status ? 'var(--accent)' : 'var(--subtle)'} />
        </marker>)}
      </defs>
      {frames.map(({ x, y, width, height, members }, i) =>
        <rect key={i} className="flow-boundary" data-members={members.map(m => m.id).join(' ')}
          x={x} y={y} width={width} height={height} rx="8" />)}
      {edges.map(({ from, to, label, back, path, change }, i) =>
        <path className="flow-link" data-change={change} data-from={from.id} data-to={to.id} d={path} key={i}
          markerEnd={`url(#${id}${change && change !== 'kept' ? change : ''})`}
          aria-label={back ? '되돌아감' : '이동'}>
          <title>{from.node.name + ' → ' + to.node.name + (label ? ' · ' + label : '')}</title>
        </path>)}
      {frames.map(({ title }, i) => <g className="flow-boundary-title" key={i}
        transform={`translate(${title.x} ${title.y})`}>
        <rect x={-title.width / 2 - 4} y={-title.height / 2 - 1} width={title.width + 8} height={title.height + 2} rx="3" />
        <Lines lines={title.lines} height={17} />
      </g>)}
      {edges.map(({ caption, change }, i) => caption &&
        <g className="flow-label" data-change={change} key={i} transform={`translate(${caption.x} ${caption.y})`}>
          <rect x={-caption.width / 2 - 5} y={-caption.height / 2 - 2}
            width={caption.width + 10} height={caption.height + 4} rx="4" />
          <Lines lines={caption.lines} height={17} />
        </g>)}
      {steps.map(step => <Step step={step} key={step.id} inspect={anchor => inspect({ step, anchor })} />)}
    </svg>
    {info && steps.includes(info.step) && <StepInfo {...info} key={info.step.id} close={() => inspect(undefined)} />}
  </div>
}

// SVG is useful for compact forks, joins and loops. For large graphs avoid
// recursive ranking and wide edge lanes entirely, even on a desktop.
function compact(graph: Graph) {
  return graph.size <= 64 && [...graph.values()].reduce((n, node) => n + node.links.length, 0) <= 100
}

function Side({ graph, diagram, before, title, note, collapse }: {
  graph: Graph; diagram?: Diagram; before?: boolean; title?: string; note?: string; collapse?: boolean
}) {
  const ref = useRef<HTMLDetailsElement>(null)
  const [width, resize] = useState<number>()
  const [expanded, toggle] = useState<boolean>()
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width) resize(entry.contentRect.width)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const label = before ? 'AS-IS · 현재 코드' : 'TO-BE · 변경 계획'
  const open = expanded ?? (!collapse || width === undefined || width >= 350)
  return <details className="flow-route" data-side={before ? 'before' : 'after'} ref={ref} open={open}>
    <summary className="flow-caption" onClick={e => { e.preventDefault(); toggle(!open) }}>{label}</summary>
    {title && <div className="diagram-subtitle">{title}</div>}
    {note && <p className="flow-problem">{note}</p>}
    {diagram && (width === undefined || diagram.width <= width)
      ? <Route label={label} diagram={diagram} />
      : <DiagramPath graph={graph} width={width} />}
  </details>
}

type View = 'before' | 'after' | 'both'

function FlowViews({ pair }: { pair: Comparison }) {
  const ref = useRef<HTMLDivElement>(null)
  const [width, resize] = useState(320)
  const [choice, select] = useState<View>()
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width) resize(Math.floor(entry.contentRect.width))
    })
    observer.observe(ref.current!)
    return () => observer.disconnect()
  }, [])
  const { asIs, toBe } = pair
  const wide = width >= 600
  const view = !asIs.size ? 'after' : !toBe.size ? 'before' :
    choice && choice !== 'both' ? choice : wide ? 'both' : 'after'
  const room = view === 'both' ? Math.floor((width - 1) / 2) : width
  const layout = useMemo(() => layoutFlows(
    pair.flow !== 'after' && compact(asIs) ? asIs : new Map(),
    pair.flow !== 'before' && compact(toBe) ? toBe : new Map(), room,
  ), [asIs, toBe, pair.flow, room])
  const modes = [['before', 'AS-IS'], ['after', 'TO-BE'], ['both', '나란히']] as const
  const sides = [asIs, toBe].map((graph, i) => {
    const [mode, label] = modes[i]
    if (view !== 'both' && mode !== view) return null
    const diagram = layout[i]
    const note = i ? pair.result : pair.problem
    const title = i ? pair.title : pair.beforeTitle ?? pair.title
    const statuses = new Set([...graph.values()].flatMap(n =>
      [n.change, ...n.links.map(link => link.change), ...(n.fields ?? []).map(field => field.change)]))
    return <div className="flow-pane" data-side={mode} key={mode}>
      <div className="flow-key">
        <strong>{i ? 'TO-BE · 변경 계획' : 'AS-IS · 현재 코드'}</strong>
        {statuses.has('kept') && <span>유지</span>}
        {statuses.has('added') && <span className="added">+ 추가</span>}
        {statuses.has('changed') && <span className="changed">~ 변경</span>}
      </div>
      {fitsDiagram(diagram, room)
        ? <Route label={label + ' · ' + title} diagram={diagram} />
        : <DiagramPath graph={graph} width={room} />}
      {note && <p className="flow-problem">{note}</p>}
    </div>
  })
  return <div className="flow-views" ref={ref}>
    {pair.beforeTitle && <div className="diagram-subtitle">AS-IS · {pair.beforeTitle}</div>}
    {pair.review && <div className="diagram-review"><strong>설계 확인</strong>{pair.review}</div>}
    {!!asIs.size && !!toBe.size && <div className="flow-switch" role="group" aria-label="도식 비교 방식">
      {modes.map(([mode, text]) => (wide || mode !== 'both') &&
        <button type="button" key={mode} aria-pressed={mode === view}
          onClick={() => select(mode)}>{text}</button>)}
    </div>}
    <div className="flow-panes">{sides}</div>
    {layout.some((d, i) => (view === 'both' || view === modes[i][0]) && fitsDiagram(d, room) &&
      d.steps.some(s => s.node.details?.length)) && <div className="flow-help">노드를 선택해 코드 위치와 설명 보기</div>}
  </div>
}

function FlowComparison({ pair }: { pair: Comparison }) {
  const { asIs, toBe } = pair
  const layout = useMemo(() => !pair.structured && compact(asIs) && compact(toBe)
    ? layoutFlows(asIs, toBe) : undefined, [pair])
  if (pair.flow) return <details className="flow-comparison" open>
    <summary>{pair.title}</summary>
    <FlowViews pair={pair} />
  </details>
  const collapseBefore = !!asIs.size && !!toBe.size && !pair.review &&
    ![...asIs.values()].some(n => n.group && n.group.kind !== 'group')
  return <details className="flow-comparison" open>
    <summary>{pair.title}</summary>
    {pair.review && <div className="diagram-review"><strong>설계 확인</strong>{pair.review}</div>}
    <div className="flow-compare">
      {!!asIs.size && <Side graph={asIs} before diagram={layout?.[0]} collapse={collapseBefore}
        title={pair.beforeTitle} note={pair.problem} />}
      {!!toBe.size && <Side graph={toBe} diagram={layout?.[1]} note={pair.result} />}
    </div>
  </details>
}

export const PlanFlowchart = memo(function PlanFlowchart(pair: Pipeline) {
  let comparisons: Comparison[] | undefined
  try {
    comparisons = parseFlows(pair) ?? legacyFlows(pair)
  } catch {
    // A malformed diagram from an older server must not hide the rest of Plan.
  }
  return <section className="plan-flow" aria-label="설계 비교">
    {comparisons ? <>
      {comparisons.map((item, i) => <FlowComparison key={i + item.title} pair={item} />)}
      <details className="flow-source">
        <summary>도식 원문</summary>
        <Source {...pair} />
      </details>
    </> : <Source {...pair} />}
  </section>
})
