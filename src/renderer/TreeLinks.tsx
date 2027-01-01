import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

type Edge = { from?: string; to: string }
type Point = { x: number; halfWidth: number; top: number; bottom: number; row: number }
type Wire = { d: string; x: number; y: number; edge: Edge; join: number }

// A lone step can still be part of a parallel branch. Keep it below its
// own parents while other branches pass by, then center the final join.
export function alignBranches(points: Map<string, Point>, edges: Edge[], availableWidth: number) {
  const rows = Map.groupBy(points, ([, p]) => p.row)
  const parents = new Map<string, Point[]>()
  const passing = new Set<number>()
  for (const edge of edges) {
    const from = edge.from && points.get(edge.from)
    const to = points.get(edge.to)
    if (!from || !to || from.row >= to.row) continue
    for (let i = from.row + 1; i < to.row; i++) passing.add(i)
    if (!parents.has(edge.to)) parents.set(edge.to, [])
    parents.get(edge.to)!.push(from)
  }
  const shifts = new Map<string, number>()
  for (const [row, cards] of rows) {
    if (cards.length !== 1 || !passing.has(row)) continue
    const [id, card] = cards[0]
    const xs = parents.get(id)?.map(p => p.x)
    if (!xs) continue
    const center = (Math.min(...xs) + Math.max(...xs)) / 2
    const limit = Math.max(0, availableWidth / 2 - card.halfWidth)
    const shift = Math.max(-limit, Math.min(limit, center - card.x))
    shifts.set(id, shift)
    card.x += shift
  }
  return shifts
}

// Descend from the prerequisite until the target's row. If a card blocks
// that column, use the nearest edge of the combined intervening footprints.
// Branch bounds include the side margins around cards and expanded groups.
function column(from: Point, to: Point, points: Map<string, Point>) {
  if (to.row === from.row + 1) return from.x
  const obstacles = [...points.values()].filter(p => p.row > from.row && p.row < to.row)
    .sort((a, b) => (a.x - a.halfWidth) - (b.x - b.halfWidth))
  let left = -Infinity, right = -Infinity
  for (const p of obstacles) {
    const start = p.x - p.halfWidth
    if (start >= right) {
      if (start >= from.x) break
      left = start
    }
    right = Math.max(right, p.x + p.halfWidth)
  }
  if (from.x >= right) return from.x
  return from.x - left <= right - from.x ? left : right
}

// Coordinates stay in graph pixels. Read the actual sizes after text wraps,
// fonts load or live progress changes the height of a card.
export function treeWires(points: Map<string, Point>, edges: Edge[], width: number): Wire[] {
  const bottoms = new Map<number, number>()
  for (const p of points.values()) bottoms.set(p.row, Math.max(bottoms.get(p.row) ?? 0, p.bottom))
  const start = { x: width / 2, halfWidth: 0, top: 0, bottom: 0, row: -1 }
  const wires: Wire[] = []
  for (const edge of edges) {
    const from = edge.from ? points.get(edge.from) : start
    const to = points.get(edge.to)
    if (!from || !to || from.row >= to.row) continue
    const x = to.x, y = to.top - 2
    const lane = column(from, to, points)
    const join = to.top - 24
    const bypass = lane === from.x ? '' : ` V${(bottoms.get(from.row) ?? 0) + 12} H${lane}`
    const d = `M${from.x} ${from.bottom}${bypass} V${join} H${x} V${y - 4}`
    wires.push({ d, x, y, edge, join })
  }
  return wires
}

export function TreeLinks({ edges, selected, children, repositories }: {
  edges: Edge[]; selected: string; children: ReactNode; repositories?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [wires, setWires] = useState<Wire[]>([])
  useLayoutEffect(() => {
    const root = ref.current!
    const cards = root.querySelectorAll<HTMLElement>(
      ':scope > .tree-level > .tree-branches > .tree-branch, :scope > .tree-level > .integration-node, ' +
      ':scope > .repository-board > .repository-box > .repository-toggle[data-step], ' +
      ':scope > .repository-board > .repository-box > .tree-branches > [data-step]')
    const measure = () => {
      const rect = root.getBoundingClientRect()
      if (!rect.width) return
      const width = root.offsetWidth
      const scale = width / rect.width
      const points = new Map<string, Point>()
      for (const card of cards) {
        const box = card.getBoundingClientRect()
        // offsetLeft is relative to the positioned level and excludes
        // the previous translation, even after a zoom or a group toggle.
        const level = card.offsetParent as HTMLElement
        points.set(card.dataset.step!, {
          row: Number(card.dataset.row), x: repositories ? (box.left + box.width / 2 - rect.left) * scale :
            level.offsetLeft + card.offsetLeft + card.offsetWidth / 2,
          halfWidth: card.offsetWidth / 2 + (card.classList.contains('repo-step') ? 5 : 0),
          top: (box.top - rect.top) * scale, bottom: (box.bottom - rect.top) * scale,
        })
      }
      if (!repositories) {
        const level = root.querySelector<HTMLElement>(':scope > .tree-level')
        const shifts = alignBranches(points, edges, level?.offsetWidth ?? width)
        for (const card of cards) {
          const shift = shifts.get(card.dataset.step!)
          card.style.translate = shift ? shift + 'px' : ''
        }
      }
      setWires(treeWires(points, edges, width))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    for (const card of cards) observer.observe(card)
    return () => observer.disconnect()
  }, [edges, repositories])
  const highlighted = ({ edge }: Wire) => selected === edge.from || selected === edge.to
  const ordered = wires.toSorted((a, b) => Number(highlighted(a)) - Number(highlighted(b)))
  const targets = Map.groupBy(ordered, w => w.edge.to)
  return <div className="tree-stages" ref={ref}>
    <svg className="stage-wires" aria-hidden="true">
      {ordered.map((wire, i) => <path key={i} d={wire.d} className={highlighted(wire) ? 'selected' : undefined}
        stroke="currentColor" fill="none" strokeWidth="1.7" strokeLinejoin="round" />)}
      {[...targets].map(([id, incoming]) => {
        const { x, y, join } = incoming[0]
        return <g key={id} className={incoming.some(highlighted) ? 'selected' : undefined}>
          {incoming.length > 1 && <circle cx={x} cy={join} r="3" fill="currentColor" />}
          <path d={`M${x} ${y} l-4.5 -7 h9 Z`} fill="currentColor" />
        </g>
      })}
    </svg>
    {children}
  </div>
}
