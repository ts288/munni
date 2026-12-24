import type { FlowNode, Graph } from '../shared/plan-flow'

interface Box { x: number; y: number; width: number; height: number }
interface Caption extends Box { lines: string[] }
interface Step extends Caption { node: FlowNode; rank: number }
interface Edge {
  from: Step; to: Step; label: string; back: boolean; path: string
  caption?: Caption
}
export interface Diagram { steps: Step[]; edges: Edge[]; width: number; height: number }

const gap = 20
const padding = 14

// The UI uses JetBrains Mono and a full-width Korean fallback. Wrap at word
// and identifier boundaries first, without relying on fonts loading in order.
function caption(text: string, limit: number, size: number): Caption {
  const lines: string[] = []
  let line = '', width = 0, max = 0
  function flush() {
    lines.push(line.trimEnd())
    max = Math.max(max, width)
    line = ''
    width = 0
  }
  for (const part of text.split(/(?=\s)|(?<=\s|[._/·-])|(?<=[a-z])(?=[A-Z])/u)) {
    const units = Array.from(part, c => c.codePointAt(0)! < 128 ? size * .61 : size * 1.03)
    if (line && width + units.reduce((a, b) => a + b, 0) > limit) flush()
    let i = 0
    for (const c of part) {
      const advance = units[i++]
      if (width + advance > limit) flush()
      if (!line && !c.trim()) continue
      line += c
      width += advance
    }
  }
  if (line) flush()
  return { x: 0, y: 0, lines, width: Math.ceil(max), height: lines.length * (size + 5) }
}

function step(node: FlowNode): Step {
  const decision = node.links.length > 1
  let text = caption(node.name, decision ? 104 : 161, 13)
  if (decision && text.lines.length > 2) {
    const wider = caption(node.name, 120, 13)
    if (wider.lines.length < text.lines.length) text = wider
  }
  return { ...text, node, rank: 0,
    width: decision ? Math.max(118, 2 * (text.width + 8)) : Math.max(84, text.width + 24),
    height: decision ? 2 * text.height + 22 : text.height + 18 }
}

// Remove only recursion-stack edges from the rank calculation. A join with an
// already visited target still needs to push that target below both parents.
function levels(graph: Graph) {
  const nodes = new Map([...graph].map(([name, node]) => [name, step(node)]))
  const targets = new Set([...graph.values()].flatMap(n => n.links.map(l => l.to)))
  const outgoing = new Map<Step, Edge[]>()
  const stack = new Set<Step>(), finished: Step[] = []
  function visit(from: Step) {
    if (outgoing.has(from)) return
    stack.add(from)
    const edges: Edge[] = []
    outgoing.set(from, edges)
    for (const link of from.node.links) {
      const to = nodes.get(link.to)!
      const back = stack.has(to)
      edges.push({ from, to, back, label: link.label, path: '',
        caption: link.label ? caption(link.label, back ? 96 : 143, 12) : undefined })
      if (!back) visit(to)
    }
    stack.delete(from)
    finished.push(from)
  }
  for (const [name, node] of nodes) if (!targets.has(name)) visit(node)
  for (const node of nodes.values()) visit(node)
  for (const node of finished.reverse()) {
    for (const edge of outgoing.get(node)!) {
      if (!edge.back) edge.to.rank = Math.max(edge.to.rank, node.rank + 1)
    }
  }
  const rows: Step[][] = []
  for (const node of nodes.values()) (rows[node.rank] ??= []).push(node)
  return { rows, outgoing }
}

interface Slot {
  node?: Step
  incoming: Edge[]
  x: number
  offsets: number[]
}
interface Row { slots: Slot[]; width: number; height: number; labelHeight: number; top: number; bottom: number }

// Each long link gets its own empty slot on every skipped level. A branch can
// bypass a step without crossing its box, then rejoin at one shared target.
function place(rows: Step[][], outgoing: Map<Step, Edge[]>) {
  const placed: Row[] = []
  let pending: Edge[] = []
  for (const [rank, steps] of rows.entries()) {
    const slots: Slot[] = []
    function add(node?: Step, edge?: Edge) {
      const slot = node && slots.find(s => s.node === node)
      if (slot && edge) slot.incoming.push(edge)
      else if (!slot) slots.push({ node, incoming: edge ? [edge] : [], x: 0, offsets: [] })
    }
    for (const edge of pending) add(edge.to.rank === rank ? edge.to : undefined, edge)
    // Order shared targets between their parents, leaving independent exits
    // on the same side as their source. Keep the authored order within a fork.
    const order = (s: Slot) => s.incoming.reduce((sum, e) => sum + pending.indexOf(e), 0) / s.incoming.length
    slots.sort((a, b) => order(a) - order(b) || a.incoming.length - b.incoming.length)
    for (const node of steps) add(node)
    let width = 0, height = 0, labelHeight = 0
    for (const slot of slots) {
      let span = 0
      for (const edge of slot.incoming) {
        const label = edge.from.rank === rank - 1 && edge.caption
        const lane = label ? label.width + 12 : 8
        slot.offsets.push(span + lane / 2)
        span += lane + gap
        if (label) labelHeight = Math.max(labelHeight, label.height + 6)
      }
      slot.offsets = slot.offsets.map(x => x - (span - gap) / 2)
      const size = Math.max(slot.node?.width ?? 10, span - gap)
      slot.x = width + size / 2
      width += size + gap
      height = Math.max(height, slot.node?.height ?? 0)
    }
    const previous = placed.at(-1)
    const fork = slots.length > 1 || previous && previous.slots.length > 1 || slots.some(s => s.incoming.length > 1)
    // Keep return labels inside the viewport, including self-loops.
    for (const node of steps) for (const edge of outgoing.get(node)!) {
      if (edge.back && edge.caption) height = Math.max(height, edge.caption.height + 20)
    }
    const top = previous ? previous.bottom + labelHeight + (fork ? 50 : 34) : padding
    placed.push({ slots, width: width - gap, height, labelHeight, top, bottom: top + height })
    pending = slots.flatMap(s => s.node ? outgoing.get(s.node)!.filter(e => !e.back) : s.incoming)
  }
  return placed
}

// Fan out above the labels and converge below them. Keep the middle segment
// vertical so wrapped labels never cover a neighbouring branch.
function curve(x: number, y: number, end: number, bottom: number) {
  const mid = (y + bottom) / 2
  return x === end ? `V${bottom}` : `C${x} ${mid} ${end} ${mid} ${end} ${bottom}`
}

function draw(rows: Row[], outgoing: Map<Step, Edge[]>): Diagram {
  const steps = rows.flatMap(r => r.slots.flatMap(s => s.node ?? []))
  const edges = steps.flatMap(node => outgoing.get(node)!)
  const width = Math.max(...rows.map(r => r.width))
  const loops = edges.filter(e => e.back)
  const gutters = [padding, padding]
  const turns = loops.map(edge => {
    const { from, to, caption } = edge
    const target = rows[to.rank].slots
    const source = rows[from.rank].slots
    const left = target[0].node === to && (target.length > 1 || source[0].node === from && source.length > 1)
    const side = left ? 0 : 1
    const size = (caption?.width ?? 6) + 24
    const offset = gutters[side] + size / 2
    gutters[side] += size
    return { edge, left, offset }
  })
  const [start, end] = gutters
  let height = 0
  for (const [i, row] of rows.entries()) {
    for (const slot of row.slots) {
      let x = start + (width - row.width) / 2 + slot.x
      if (slot.node && row.slots.length === 1 && slot.incoming.length === 1) {
        const parent = slot.incoming[0].from
        if (parent.rank === i - 1 && parent.node.links.length === 1) {
          const half = row.width / 2
          x = Math.min(start + width - half, Math.max(start + half, parent.x))
        }
      }
      if (slot.node) {
        slot.node.x = x
        slot.node.y = (row.top + row.bottom) / 2
        height = row.bottom + padding
      }
      for (const [j, edge] of slot.incoming.entries()) {
        const { from, to, caption } = edge
        const first = i === from.rank + 1
        const previous = rows[i - 1]
        const lane = x + slot.offsets[j]
        const mid = (previous.bottom + row.top) / 2
        const a = mid - row.labelHeight / 2
        const b = mid + row.labelHeight / 2
        if (first) {
          const y = from.y + from.height / 2
          edge.path = `M${from.x} ${y}` + curve(from.x, y, lane, a)
          if (caption) { caption.x = lane; caption.y = mid }
        } else {
          const bridge = previous.slots.find(s => !s.node && s.incoming[0] === edge)!
          const before = start + (width - previous.width) / 2 + bridge.x
          edge.path += curve(before, previous.bottom, lane, a)
        }
        edge.path += `V${b}`
        edge.path += slot.node ? curve(lane, b, x, to.y - to.height / 2 - 10) + `v8` : `V${row.bottom}`
      }
    }
  }

  // Returns run around the outside of the graph. Enter a side port when
  // available, otherwise use the space above/below the entire row.
  for (const { edge, left, offset } of turns) {
    const { from, to, caption } = edge
    const x = left ? start - offset : start + width + offset
    const side = left ? -1 : 1
    const open = (node: Step) => rows[node.rank].slots.at(left ? 0 : -1)?.node === node
    const exit = open(from) && from !== to
    const y1 = exit ? from.y : rows[from.rank].bottom + 12
    const y2 = open(to) ? to.y : rows[to.rank].top - 12
    const r = 7 * side
    edge.path = (exit ? `M${from.x + side * from.width / 2} ${y1}` :
      `M${from.x} ${from.y + from.height / 2}V${y1}`) +
      `H${x - r}Q${x} ${y1} ${x} ${y1 - 7}V${y2 + 7}Q${x} ${y2} ${x - r} ${y2}` +
      (open(to) ? `H${to.x + side * (to.width / 2 + 2)}` : `H${to.x}V${to.y - to.height / 2 - 2}`)
    if (caption) { caption.x = x; caption.y = (y1 + y2) / 2 }
  }
  return { steps, edges, width: start + width + end, height }
}

// Align common milestones only when they are close. A long detour on one
// side should not leave a large empty column in the other diagram.
function align(left: Row[], right: Row[]) {
  function push(rows: Row[], index: number, delta: number) {
    for (const row of rows.slice(index)) { row.top += delta; row.bottom += delta }
  }
  let next = 0
  for (const [i, row] of left.entries()) {
    const names = new Set(row.slots.flatMap(s => s.node?.node.name ?? []))
    const j = right.findIndex((r, k) => k >= next && r.slots.some(s => s.node && names.has(s.node.node.name)))
    if (j < 0) continue
    const delta = row.top + row.height / 2 - right[j].top - right[j].height / 2
    if (Math.abs(delta) > 150) continue
    if (delta > 0) push(right, j, delta)
    else push(left, i, -delta)
    next = j + 1
  }
}

export function layoutFlows(asIs: Graph, toBe: Graph): [Diagram, Diagram] {
  const left = levels(asIs), right = levels(toBe)
  const a = place(left.rows, left.outgoing), b = place(right.rows, right.outgoing)
  align(a, b)
  return [draw(a, left.outgoing), draw(b, right.outgoing)]
}
