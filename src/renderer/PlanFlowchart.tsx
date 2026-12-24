import { memo, useId } from 'react'
import { parseFlows, type Comparison, type Pipeline } from '../shared/plan-flow'
import { layoutFlows, type Diagram } from './flow-layout'
import { legacyFlows } from './legacy-flow'

const markers = new Map([['[+]', 'added'], ['[~]', 'changed'], ['[-]', 'removed']])

// JetBrains Mono supplies the lines and ASCII. Reserve two of its cells per
// Korean/CJK character even when the OS substitutes a proportional font.
const tokens = /(\[[+~-]\]|[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff01-\uff60]+)/gu

function Flowchart({ label, source }: { label: string; source: string }) {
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
    <Flowchart label="AS-IS · 현재 코드" source={asIs} />
    <Flowchart label="TO-BE · 변경 계획" source={toBe} />
  </div>
}

const changes = { added: ['+', '추가'], removed: ['−', '삭제'], changed: ['~', '변경'] }

function Lines({ lines, height }: { lines: string[]; height: number }) {
  return <text textAnchor="middle">
    {lines.map((line, i) => <tspan x={0} y={(i - (lines.length - 1) / 2) * height}
      dominantBaseline="central" key={i}>{line}</tspan>)}
  </text>
}

function Step({ step }: { step: Diagram['steps'][number] }) {
  const { node, x, y, lines } = step
  const change = node.change && changes[node.change]
  const w = step.width / 2, h = step.height / 2
  const decision = node.links.length > 1
  return <g className={'flow-step ' + (node.change ?? '')} transform={`translate(${x} ${y})`}>
    <title>{node.name}</title>
    {decision ? <polygon className="flow-shape" points={`0,${-h} ${w},0 0,${h} ${-w},0`} /> :
      <rect className="flow-shape" x={-w} y={-h} width={step.width} height={step.height} rx="6" />}
    <Lines lines={lines} height={18} />
    {change && <g className="flow-mark" aria-label={change[1]}
      transform={decision ? `translate(${w / 2} ${-h / 2})` : `translate(${w - 3} ${-h + 3})`}>
      <circle r="8" />
      <text textAnchor="middle" dominantBaseline="central">{change[0]}</text>
    </g>}
  </g>
}

function Route({ label, diagram }: { label: string; diagram: Diagram }) {
  const id = useId()
  const { width, height, steps, edges } = diagram
  return <div className="flow-route" style={{ minWidth: `min(100%, ${Math.max(276, Math.ceil(width * .9))}px)` }}>
    <div className="flow-caption">{label}</div>
    <div className="flow-scroll" tabIndex={0} aria-label={label}>
      <svg className="flow-diagram" viewBox={`0 0 ${width} ${height}`} width={width} height={height}
        style={{ minWidth: Math.round(width * .88) }} role="img" aria-label={label}>
        <defs>
          <marker id={id} markerUnits="userSpaceOnUse" markerWidth="8" markerHeight="8"
            refX="7" refY="4" orient="auto">
            <path d="M0 0L8 4L0 8Z" fill="var(--subtle)" />
          </marker>
        </defs>
        {edges.map(({ from, to, label, back, path }, i) =>
          <path className="flow-link" d={path} key={i} markerEnd={`url(#${id})`}
            aria-label={back ? '되돌아감' : '이동'}>
            <title>{from.node.name + ' → ' + to.node.name + (label ? ' · ' + label : '')}</title>
          </path>)}
        {edges.map(({ caption }, i) => caption &&
          <g className="flow-label" key={i} transform={`translate(${caption.x} ${caption.y})`}>
            <rect x={-caption.width / 2 - 5} y={-caption.height / 2 - 2}
              width={caption.width + 10} height={caption.height + 4} rx="4" />
            <Lines lines={caption.lines} height={17} />
          </g>)}
        {steps.map(step => <Step step={step} key={step.node.name} />)}
      </svg>
    </div>
  </div>
}

function FlowComparison({ pair }: { pair: Comparison }) {
  const [left, right] = layoutFlows(pair.asIs, pair.toBe)
  return <details className="flow-comparison" open>
    <summary>{pair.title}</summary>
    {pair.problem && <p className="flow-problem">{pair.problem}</p>}
    <div className="flow-compare">
      <Route label="AS-IS · 현재 코드" diagram={left} />
      <Route label="TO-BE · 변경 계획" diagram={right} />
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
  return <section className="plan-flow" aria-label="처리 흐름 비교">
    <div className="flow-key">
      <span className="added">[+] 추가</span>
      <span className="changed">[~] 변경</span>
      <span className="removed">[-] 삭제</span>
    </div>
    {comparisons ? <>
      {comparisons.map((item, i) => <FlowComparison key={i + item.title} pair={item} />)}
      <details className="flow-source">
        <summary>흐름도 원문</summary>
        <Source {...pair} />
      </details>
    </> : <Source {...pair} />}
  </section>
})
