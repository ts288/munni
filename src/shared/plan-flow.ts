import type { Phase } from './plan'

export type Pipeline = NonNullable<Phase['pipeline']>
export type Change = 'added' | 'kept' | 'changed'
export interface Link { to: string; label: string; change?: Change }
export type ViewGroup =
  | { kind: 'group' | 'tree'; title: string }
  | { kind: 'table' | 'sequence'; columns: string[] }
export interface FlowNode {
  name: string
  subtitle?: string
  fields?: { text: string; change?: Change }[]
  links: Link[]
  decision?: boolean
  change?: Change
  details?: string[]
  group?: ViewGroup
  depth?: number
}
export type Graph = Map<string, FlowNode>
export interface Comparison {
  title: string
  review?: string
  problem?: string
  result?: string
  asIs: Graph
  toBe: Graph
  structured?: boolean
  flow?: 'before' | 'after' | 'both'
  beforeTitle?: string
}

type Section = { title: string; note?: string; review?: string; nodes: Graph; flow?: boolean }
const identifier = /^[\p{L}\p{N}_.:-]+$/u
const isChange = (mark: string): mark is Change => mark === 'added' || mark === 'kept' || mark === 'changed'

function startGroup(line: string): ViewGroup | undefined {
  const [directive] = line.split(/\s+/u, 1)
  const text = line.slice(directive.length).trim()
  if (directive === '@tree') return { kind: 'tree', title: text }
  if (directive === '@group' && text) return { kind: 'group', title: text }
  if (directive !== '@table' && directive !== '@sequence') return
  const columns = text.split('|').map(c => c.trim())
  if (columns.length < 2 || columns.some(c => !c)) throw new Error('Expected column names separated by | in ' + line)
  return { kind: directive === '@table' ? 'table' : 'sequence', columns }
}

// Keep the persisted wire format (two strings). @flow uses names as local
// references. @diagram keeps identity independent of the reader-facing text.
function sections(source: string, structured: boolean, after: boolean) {
  const groups = new Map<string, Section>()
  let current: Section | undefined, group: FlowNode['group']
  let startSize = 0, previousDepth = -1
  const edges: (Link & { from: string })[] = []
  const decisions = new Set<string>()
  const subtitles = new Map<string, string>()
  const fields: { id: string; text: string; change?: Change }[] = []
  function finish() {
    if (!current) return
    if (group) throw new Error('Missing @end for @' + group.kind)
    const { nodes, title } = current
    if (!nodes.size) throw new Error('Missing pipeline nodes in ' + title)
    if (decisions.size && !current.flow) throw new Error('@decision requires @layout flow in ' + title)
    if (subtitles.size && !current.flow) throw new Error('@label requires @layout flow in ' + title)
    if (current.flow) {
      for (const [id, node] of nodes) {
        if (node.group && node.group.kind !== 'group')
          throw new Error('Use a separate @diagram for @' + node.group.kind + ' and @layout flow in ' + title)
        node.decision = decisions.has(id)
        decisions.delete(id)
      }
      if (decisions.size) throw new Error('Unknown decision node in ' + title + ': ' + [...decisions][0])
      for (const [id, subtitle] of subtitles) {
        const node = nodes.get(id)
        if (!node) throw new Error('Unknown @label node in ' + title + ': ' + id)
        node.subtitle = subtitle
      }
      subtitles.clear()
    }
    // Field order and change marks come from this view alone. Rows can
    // precede the node they describe and need no identity across revisions.
    for (const { id, ...field } of fields) {
      const node = nodes.get(id)
      if (!node) throw new Error('Unknown @field node in ' + title + ': ' + id)
      if (node.group && 'columns' in node.group)
        throw new Error('Cannot attach @field to @' + node.group.kind + ' row: ' + id)
      node.fields ??= []
      node.fields.push(field)
    }
    fields.length = 0
    const seen = new Map<string, Link>()
    for (const { from, ...link } of edges) {
      const { to, label, change } = link
      if (change && !current.flow) throw new Error('Link status requires @layout flow in ' + title)
      const node = nodes.get(from)
      const target = nodes.get(to)
      if (!node || !target) throw new Error('Unknown node in ' + title + ': ' + (!node ? from : to))
      const key = JSON.stringify([from, to, label])
      const previous = seen.get(key)
      if (previous) {
        if (previous.change || change) throw new Error('Duplicate marked link in ' + title + ': ' + from + ' -> ' + to)
        continue
      }
      node.links.push(link)
      seen.set(key, link)
    }
    edges.length = 0
  }
  for (const raw of source.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const header = structured ? /^@diagram\s+(\S+)\s*\|\s*(.+)$/u.exec(line) : /^@flow\s+(.+)$/u.exec(line)
    if (header) {
      finish()
      const id = header[1]
      if (structured && !identifier.test(id)) throw new Error('Invalid diagram ID: ' + id)
      if (groups.has(id)) throw new Error('Duplicate pipeline section: ' + id)
      current = { title: header[2] ?? id, nodes: new Map() }
      groups.set(id, current)
      continue
    }
    if (!current) throw new Error('Start both pipeline diagrams with @flow or use @diagram id | title')
    if (line.startsWith('! ') && !current.note) {
      current.note = line.slice(2).trim()
      continue
    }
    const nodes = current.nodes
    if (structured && line === '@layout flow') {
      if (group || current.flow) throw new Error('Use @layout flow once outside groups in ' + current.title)
      current.flow = true
      continue
    }
    if (structured && line.startsWith('@decision ')) {
      const id = line.slice(10).trim()
      if (!identifier.test(id) || decisions.has(id)) throw new Error('Invalid or duplicate @decision: ' + id)
      decisions.add(id)
      continue
    }
    if (structured && line.startsWith('@label ')) {
      const [id, subtitle, extra] = line.slice(7).split('|').map(s => s.trim())
      if (!identifier.test(id) || !subtitle || extra !== undefined || subtitles.has(id))
        throw new Error('Invalid or duplicate @label: ' + id)
      subtitles.set(id, subtitle)
      continue
    }
    if (structured && line.startsWith('@field ')) {
      const [id, text, change, extra] = line.slice(7).split('|').map(s => s.trim())
      if (!identifier.test(id) || !text || extra !== undefined)
        throw new Error('Expected @field id | text | optional status: ' + line.slice(0, 100))
      if (change !== undefined) {
        if (!after || !isChange(change))
          throw new Error('Use @field status added, changed or kept only in TO-BE: ' + line.slice(0, 100))
        fields.push({ id, text, change })
      } else fields.push({ id, text })
      continue
    }
    if (structured && line.startsWith('@review ')) {
      if (!after || current.review || group) throw new Error('Use @review once outside groups in TO-BE')
      current.review = line.slice(8).trim()
      continue
    }
    if (structured && line === '@end') {
      if (!group) throw new Error('Unexpected @end in ' + current.title)
      if (nodes.size === startSize) throw new Error('Empty @' + group.kind + ' in ' + current.title)
      group = undefined
      continue
    }
    if (structured && line.startsWith('@')) {
      if (group) throw new Error('Close the previous diagram group with @end')
      group = startGroup(line)
      if (!group) throw new Error('Unknown diagram directive: ' + line.slice(0, 100))
      startSize = nodes.size
      previousDepth = -1
      continue
    }
    const [path, label, ...details] = line.split('|').map(s => s.trim())
    if (structured && !/->|→/.test(path)) {
      const depth = group?.kind === 'tree' ? path.match(/^>+/)?.[0].length ?? 0 : 0
      const [id, mark, extra] = path.slice(depth).trim().split(/\s+/)
      if (!identifier.test(id) || !label || extra || details.some(s => !s) ||
          (mark && (!after || !isChange(mark)))) {
        throw new Error('Expected id [added|kept|changed] | title | optional detail. Use status only in TO-BE: ' + line.slice(0, 100))
      }
      if (nodes.has(id)) throw new Error('Duplicate diagram node: ' + id)
      if (group && 'columns' in group && details.length + 1 !== group.columns.length)
        throw new Error('Expected ' + group.columns.length + ' cells in ' + id)
      if (group?.kind === 'tree') {
        if (depth > previousDepth + 1) throw new Error('Missing tree parent for ' + id)
        previousDepth = depth
      }
      nodes.set(id, { name: label, links: [], details, group, change: mark as Change | undefined, depth })
      continue
    }
    if (group && group.kind !== 'group') throw new Error('Expected a row inside @' + group.kind)
    const names = path.split(/->|→/).map(s => s.trim())
    if (label === '' || (label && names.length !== 2) ||
        names.some(s => !s || structured && !identifier.test(s)) || /^!(?:\s|$)|^@(flow|diagram)(?:\s|$)/.test(line)) {
      throw new Error('Expected pipeline step, chain or From -> To | label: ' + line.slice(0, 100))
    }
    if (!structured) for (const name of names) {
      if (!nodes.has(name)) nodes.set(name, { name, links: [] })
    }
    if (details.length) {
      const [change] = details
      if (!structured || !after || details.length !== 1 || !isChange(change))
        throw new Error('Expected From -> To | label | added, changed or kept in TO-BE flow: ' + line.slice(0, 100))
      edges.push({ from: names[0], to: names[1], label, change })
    } else {
      for (let i = 1; i < names.length; i++) edges.push({ from: names[i - 1], to: names[i], label: label ?? '' })
    }
  }
  finish()
  return groups
}

export function parseFlows({ asIs, toBe }: Pipeline): Comparison[] | undefined {
  const kind = (s: string) => /^@(flow|diagram)(?:\s|$)/.exec(s.trimStart())?.[1]
  const format = kind(asIs) ?? kind(toBe)
  if (!format) return
  const structured = format === 'diagram'
  const before = sections(asIs, structured, false), after = sections(toBe, structured, true)
  if (!before.size || !after.size) throw new Error('Both pipeline sides must contain diagrams')
  return Array.from(new Set([...before.keys(), ...after.keys()]), id => {
    const left = before.get(id), right = after.get(id)
    if (!structured && (!left || !right)) throw new Error('Use the same @flow titles on both sides: ' + id)
    if (structured && left && right) for (const [key, node] of right.nodes) {
      if (!left.nodes.has(key)) continue
      if (node.change === 'added') throw new Error('Existing diagram node marked added: ' + key)
      node.change ??= 'kept'
    }
    // Omitting an existing route from one view does not mean it was deleted
    // or added. Legacy names and differences in links are not semantic IDs.
    const title = right?.title ?? left!.title
    const flow = left?.flow ? (right?.flow ? 'both' : 'before') : right?.flow ? 'after' : undefined
    return { title, structured, flow, review: right?.review, beforeTitle: left?.title !== title ? left?.title : undefined,
      problem: left?.note, result: right?.note, asIs: left?.nodes ?? new Map(), toBe: right?.nodes ?? new Map() }
  })
}
