import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

type Edge = { from?: string; to: string }
type Point = { x: number; top: number; bottom: number; row: number }
type Wire = { d: string; x: number; y: number; edge: Edge }

// Coordinates stay in graph pixels. Read the actual sizes after text wraps,
// fonts load or live progress changes the height of a card.
export function treeWires(points: Map<string, Point>, edges: Edge[], width: number): Wire[] {
  const bottoms = new Map<number, number>()
  for (const p of points.values()) bottoms.set(p.row, Math.max(bottoms.get(p.row) ?? 0, p.bottom))
  const start = { x: width / 2, top: 0, bottom: 0, row: -1 }
  const wires: Wire[] = []
  for (const edge of edges) {
    const from = edge.from ? points.get(edge.from) : start
    const to = points.get(edge.to)
    if (!from || !to || from.row >= to.row) continue
    const x = to.x, y = to.top - 2
    const mid = (bottoms.get(from.row) ?? 0) + 21
    // A prerequisite that skips a row must go around its cards.
    const bypass = to.row > from.row + 1 ? ' H' + (width - 6) + ' V' + (to.top - 34) : ''
    const d = 'M' + from.x + ' ' + from.bottom + ' V' + mid + bypass + ' H' + x + ' V' + (y - 4)
    wires.push({ d, x, y, edge })
  }
  return wires
}

export function TreeLinks({ edges, selected, children }: {
  edges: Edge[]; selected: string; children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [wires, setWires] = useState<Wire[]>([])
  useLayoutEffect(() => {
    const root = ref.current!
    const cards = root.querySelectorAll<HTMLElement>(
      ':scope > .tree-level > .tree-branches > .tree-branch, :scope > .tree-level > .integration-node')
    const measure = () => {
      const rect = root.getBoundingClientRect()
      if (!rect.width) return
      const scale = root.offsetWidth / rect.width
      const points = new Map<string, Point>()
      for (const card of cards) {
        const box = card.getBoundingClientRect()
        points.set(card.dataset.step!, {
          row: Number(card.dataset.row), x: (box.left + box.width / 2 - rect.left) * scale,
          top: (box.top - rect.top) * scale, bottom: (box.bottom - rect.top) * scale,
        })
      }
      setWires(treeWires(points, edges, root.offsetWidth))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    for (const card of cards) observer.observe(card)
    return () => observer.disconnect()
  }, [edges])
  return <div className="tree-stages" ref={ref}>
    <svg className="stage-wires" aria-hidden="true">
      {wires.map(({ d, x, y, edge }, i) => <g key={i}
        className={selected === edge.from || selected === edge.to ? 'selected' : undefined}>
        <path d={d} stroke="currentColor" fill="none" strokeWidth="1.7" strokeLinejoin="round" />
        <path d={`M${x} ${y} l-4.5 -7 h9 Z`} fill="currentColor" />
      </g>)}
    </svg>
    {children}
  </div>
}
