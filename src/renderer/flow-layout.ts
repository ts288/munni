import type { Change, FlowNode, Graph } from '../shared/plan-flow'

interface Box { x: number; y: number; width: number; height: number }
interface Caption extends Box { lines: string[] }
interface Step extends Caption {
  subtitle?: Caption; heading?: Caption; id: string; decision: boolean; node: FlowNode; rank: number
  fields: (Caption & { change?: Change })[]
  fieldHeight: number
}
interface Edge {
  from: Step; to: Step; label: string; back: boolean; path: string
  caption?: Caption; change?: Change
}
interface Frame extends Box { title: Caption; members: Step[] }
export interface Diagram { frames: Frame[]; steps: Step[]; edges: Edge[]; width: number; height: number }

const padding = 14
const framePad = 10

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
  // Keep URL parameters together. If the verb fits but the path doesn't,
  // give the path its own line before trying a slash boundary.
  const parts = text.split(/(?=\s)|(?<=\s)/u).flatMap(word => {
    if (!word.includes('/')) return word.split(/(?<=[._·-])|(?<=[a-z])(?=[A-Z])/u)
    return word.length * size * .61 <= limit ? [word] : word.split(/(?=\/)/u)
  })
  for (const part of parts) {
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

// When an assignment needs two lines, keep the value together if it fits.
// This is only a preferred wrap point. Fields can contain any other text.
function fieldCaption(text: string, limit: number) {
  const label = caption(text, limit, 12)
  if (label.lines.length === 1) return label
  const parts = text.split(/(?<= [=←→]) /u)
  if (parts.length !== 2) return label
  const widths = parts.map(part => caption(part, Infinity, 12).width)
  const width = Math.max(...widths)
  if (width > limit) return label
  return { ...label, lines: parts, width, height: 34 }
}

function step(id: string, node: FlowNode, room = Infinity): Step {
  const decision = node.decision ?? node.links.length > 1
  const limit = decision ? Math.max(60, Math.floor(room / 2 - 8)) : Math.max(48, Math.floor(room - 24))
  let text = caption(node.name, Math.min(limit, decision ? 104 : 161), 13)
  if (decision && text.lines.length > 2 && limit > 104) {
    const wider = caption(node.name, Math.min(limit, 120), 13)
    if (wider.lines.length < text.lines.length) text = wider
  }
  const subtitle = node.subtitle ? caption(node.subtitle, Math.min(limit, 248), 12) : undefined
  // Keep the data with its operation when rows are refitted for a narrow
  // column or transaction. A diamond uses the central band for both.
  const fields = (node.fields ?? []).map(({ text, change }) => {
    const mark = change === 'added' ? '+ ' : change === 'changed' ? '~ ' : ''
    return { ...fieldCaption(mark + text, Math.min(limit, 232)), change }
  })
  const width = Math.max(text.width, subtitle?.width ?? 0, ...fields.map(f => f.width))
  const head = text.height + (subtitle ? subtitle.height + 3 : 0)
  const gap = fields.some(f => f.lines.length > 1) ? 6 : 2
  const fieldHeight = fields.length ? 12 + fields.reduce((sum, f) => sum + f.height + gap, -gap) : 0
  const height = head + fieldHeight
  let top = head - height / 2 + 12
  for (const field of fields) {
    field.y = top + field.height / 2
    top += field.height + gap
  }
  return { ...text, id, decision, node, subtitle, fields, fieldHeight, rank: 0,
    width: decision ? Math.max(118, 2 * (width + 8)) : Math.max(room < 96 ? 68 : 84, width + 24),
    height: decision ? 2 * height + 22 : height + 18 }
}

// Remove only recursion-stack edges from the rank calculation. A join with an
// already visited target still needs to push that target below both parents.
function levels(graph: Graph) {
  const nodes = new Map([...graph].map(([name, node]) => [name, step(name, node)]))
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
      const mark = link.change === 'added' ? '+ ' : link.change === 'changed' ? '~ ' : ''
      const label = mark + link.label
      edges.push({ from, to, back, label, change: link.change, path: '',
        caption: label ? caption(label, back ? 96 : 143, 12) : undefined })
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
interface Row { header: number; slots: Slot[]; width: number; height: number; labelHeight: number; top: number; bottom: number }

// Each long link gets its own empty slot on every skipped level. A branch can
// bypass a step without crossing its box, then rejoin at one shared target.
function place(rows: Step[][], outgoing: Map<Step, Edge[]>, available: number) {
  const gap = Number.isFinite(available) ? 12 : 20
  const placed: Row[] = []
  const groups = new Map<NonNullable<FlowNode['group']>, { room: number; members: Step[]; width: number }>()
  let pending: Edge[] = []
  const layers = rows.map((steps, rank) => {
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
    // A bypass only needs room for its label on the first segment.
    const budget = available - 2 * padding - gap * (slots.length - 1)
    const reserved = slots.reduce((total, s) => {
      if (s.node) return total
      const edge = s.incoming[0]
      return total + (edge.from.rank === rank - 1 && edge.caption ? edge.caption.width + 12 : 10)
    }, 0)
    const room = (budget - reserved) / steps.length
    for (const node of steps) {
      const group = node.node.group
      if (!group) continue
      const spec = groups.get(group) ?? { room: Infinity, members: [], width: 0 }
      spec.room = Math.min(spec.room, room - framePad * 2)
      spec.members.push(node)
      groups.set(group, spec)
    }
    pending = slots.flatMap(s => s.node ? outgoing.get(s.node)!.filter(e => !e.back) : s.incoming)
    return { slots, room, steps }
  })

  // Wrap all members for the narrowest row before sizing a shared boundary.
  for (const [group, spec] of groups) {
    if (group.kind !== 'group') continue
    for (const member of spec.members) {
      const { rank, id, node } = member
      Object.assign(member, step(id, node, spec.room), { rank })
    }
    const heading = caption(group.title, Math.max(68, Math.min(176, spec.room)), 12)
    spec.members[0].heading = heading
    spec.width = Math.max(heading.width, ...spec.members.map(s => s.width)) + 2 * framePad
  }
  for (const [rank, { slots, room, steps }] of layers.entries()) {
    const spare = steps.reduce((sum, n) => sum + Math.max(0, room - (n.node.group ? groups.get(n.node.group)!.width : n.width)), 0)
    const large = steps.filter(n => !n.node.group && n.width > room).length
    let header = 0
    let width = 0, height = 0, labelHeight = 0
    for (const slot of slots) {
      const node = slot.node, group = node?.node.group
      const inner = large ? room + spare / large : room
      if (node && !group && (node.width > inner || inner < 96))
        Object.assign(node, step(node.id, node.node, inner), { rank })
      if (node?.heading) header = Math.max(header, node.heading.height + 16)
      let span = 0
      for (const edge of slot.incoming) {
        if (node && edge.caption && edge.caption.width + 12 > room && edge.from.rank === rank - 1)
          edge.caption = caption(edge.label, Math.max(64, room - 12), 12)
        const label = edge.from.rank === rank - 1 && edge.caption
        const lane = label ? label.width + 12 : 8
        slot.offsets.push(span + lane / 2)
        span += lane + gap
        if (label) labelHeight = Math.max(labelHeight, label.height + 6)
      }
      slot.offsets = slot.offsets.map(x => x - (span - gap) / 2)
      const size = Math.max(group ? groups.get(group)!.width : node?.width ?? 10, span - gap)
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
    const space = Number.isFinite(available) ? (fork ? 36 : 26) : (fork ? 50 : 34)
    const top = header + (previous ? previous.bottom + labelHeight + space : padding)
    placed.push({ header, slots, width: width - gap, height, labelHeight, top, bottom: top + height })
  }
  // A single column inside a group stays put even if the neighbouring
  // branch ends sooner. Only shift complete rows so bypasses move with them.
  for (const { members } of groups.values()) {
    const rows = members.map(s => placed[s.rank])
    if (new Set(rows).size !== rows.length) continue
    const xs = rows.map((r, i) => r.slots.find(s => s.node === members[i])!.x)
    const left = Math.max(...xs)
    const right = Math.max(...rows.map((r, i) => r.width - xs[i]))
    if (left + right > available - 2 * padding) continue
    rows.forEach((r, i) => {
      // Give an adjacent single lane the same center on each row too.
      // This keeps the final write on its own path beside an atomic group.
      const extra = left - xs[i], trailing = right - (r.width - xs[i])
      for (const slot of r.slots) {
        const lane = r.slots.length === 2 && !slot.node?.node.group
        if (lane && slot.x < xs[i]) slot.x += extra / 2
        else if (lane && slot.x > xs[i]) slot.x += extra + trailing / 2
        else slot.x += extra
      }
      r.width = left + right
    })
  }
  return placed
}

// Round just the corners of an orthogonal run inside a clear band.
// Shrink the radius when the two lanes are close together.
const corner = 4
function elbow(x: number, end: number, top: number, bottom: number) {
  if (x === end) return ''
  const mid = (top + bottom) / 2
  const r = Math.min(corner, (bottom - top) / 2, Math.abs(end - x) / 3)
  const dx = Math.sign(end - x) * r
  return `V${mid - r}Q${x} ${mid} ${x + dx} ${mid}H${end - dx}Q${end} ${mid} ${end} ${mid + r}`
}

function draw(rows: Row[], outgoing: Map<Step, Edge[]>): Diagram {
  if (!rows.length) return { steps: [], edges: [], frames: [], width: 0, height: 0 }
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
      if (slot.node && !slot.node.node.group && row.slots.length === 1 && slot.incoming.length === 1) {
        const parent = slot.incoming[0].from
        const parallel = rows[parent.rank].slots.some(s => s.node?.node.group) && !parent.node.group
        if ((slot.node.node.decision === undefined || parallel) && parent.rank === i - 1 && parent.node.links.length === 1) {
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
        const lane = row.labelHeight ? x + slot.offsets[j] : x
        const mid = (previous.bottom + row.top - row.header) / 2
        const approach = row.top - row.header - 10
        let top = previous.bottom
        let bottom = row.labelHeight ? mid - row.labelHeight / 2 : approach
        let sourceX = from.x
        if (first) {
          // A single exit can move along the bottom of a box to avoid a
          // tiny jog. Diamonds and forks keep their common central port.
          if (!from.decision && from.node.links.length === 1 && Math.abs(lane - from.x) <= from.width / 4)
            sourceX = lane
          const sourceY = from.y + from.height / 2
          edge.path = `M${sourceX} ${sourceY}`
          if (caption) { caption.x = lane; caption.y = mid }
        } else {
          const bridge = previous.slots.find(s => !s.node && s.incoming[0] === edge)!
          sourceX = start + (width - previous.width) / 2 + bridge.x
          // An outside bypass can turn outwards alongside the skipped row.
          // Keep it well clear of the next fork so they don't look joined.
          if (!slot.node && bridge === previous.slots.at(lane < sourceX ? 0 : -1)) {
            top = previous.top
            bottom = previous.bottom
          }
        }
        edge.path += elbow(sourceX, lane, top, bottom)
        if (slot.node) {
          edge.path += elbow(lane, x, mid + row.labelHeight / 2, approach)
          edge.path += 'V' + (to.y - to.height / 2 - 2)
        }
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
    const r = corner * side
    edge.path = (exit ? `M${from.x + side * from.width / 2} ${y1}` :
      `M${from.x} ${from.y + from.height / 2}V${y1}`) +
      `H${x - r}Q${x} ${y1} ${x} ${y1 - corner}V${y2 + corner}Q${x} ${y2} ${x - r} ${y2}` +
      (open(to) ? `H${to.x + side * (to.width / 2 + 2)}` : `H${to.x}V${to.y - to.height / 2 - 2}`)
    if (caption) { caption.x = x; caption.y = (y1 + y2) / 2 }
  }
  const frames = steps.filter(s => s.heading).map(first => {
    const members = steps.filter(s => s.node.group === first.node.group)
    const title = first.heading!
    const span = (s: Step) => Math.max(s.width, s.heading?.width ?? 0) / 2 + framePad
    const left = Math.min(...members.map(s => s.x - span(s)))
    const right = Math.max(...members.map(s => s.x + span(s)))
    const top = rows[first.rank].top - title.height - 16
    const bottom = Math.max(...members.map(s => s.y + s.height / 2)) + framePad
    title.x = (right + left) / 2
    title.y = top + title.height / 2
    return { x: left, y: top, width: right - left, height: bottom - top, title, members }
  })
  return { steps, edges, frames, width: start + width + end, height }
}

// Never draw a boundary that would claim other operations as members.
// The accessible path view retains explicit membership for interleaved groups.
export function fitsDiagram(d: Diagram, room: number) {
  return d.steps.length > 0 && d.width <= room && d.frames.every((f, i) => {
    const overlaps = (x: number, y: number, width: number, height: number) =>
      x < f.x + f.width && x + width > f.x && y < f.y + f.height && y + height > f.y
    return !d.frames.slice(i + 1).some(g => overlaps(g.x, g.y, g.width, g.height)) &&
      !d.steps.some(s => !f.members.includes(s) && overlaps(s.x - s.width / 2, s.y - s.height / 2, s.width, s.height))
  })
}

// Pad the space before matching IDs instead of stretching nodes or moving
// the labels inside a lane. Keep authored branch order if paths cross.
function alignSlots(a: Row, b: Row, available: number) {
  const offsets = new Map<Slot, number>()
  let left = 0, right = 0, next = 0
  for (const slot of a.slots) {
    const id = slot.node?.id
    if (!id) continue
    const j = b.slots.findIndex((s, index) => index >= next && s.node?.id === id)
    if (j < 0) continue
    const delta = slot.x + left - b.slots[j].x - right
    offsets.set(delta > 0 ? b.slots[j] : slot, Math.abs(delta))
    if (delta > 0) right += delta
    else left -= delta
    next = j + 1
  }
  const width = Math.max(a.width + left, b.width + right)
  if (width + 2 * padding > available) return
  for (const row of [a, b]) {
    let shift = 0
    for (const slot of row.slots) {
      shift += offsets.get(slot) ?? 0
      slot.x += shift
    }
    row.width = width
  }
}

// Align common milestones only when they are close. A long detour on one
// side should not leave a large empty column in the other diagram.
function align(left: Row[], right: Row[], available: number) {
  function push(rows: Row[], index: number, delta: number) {
    for (const row of rows.slice(index)) { row.top += delta; row.bottom += delta }
  }
  let next = 0
  for (const [i, row] of left.entries()) {
    const ids = new Set(row.slots.flatMap(s => s.node?.id ?? []))
    const j = right.findIndex((r, k) => k >= next && r.slots.some(s => s.node && ids.has(s.node.id)))
    if (j < 0) continue
    const delta = row.top + row.height / 2 - right[j].top - right[j].height / 2
    if (Math.abs(delta) > (Number.isFinite(available) ? 195 : 150)) continue
    if (Number.isFinite(available)) alignSlots(row, right[j], available)
    if (delta > 0) push(right, j, delta)
    else push(left, i, -delta)
    next = j + 1
  }
}

export function layoutFlows(asIs: Graph, toBe: Graph, available = Infinity): [Diagram, Diagram] {
  const left = levels(asIs), right = levels(toBe)
  const a = place(left.rows, left.outgoing, available), b = place(right.rows, right.outgoing, available)
  align(a, b, available)
  return [draw(a, left.outgoing), draw(b, right.outgoing)]
}
