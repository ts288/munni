import type { Phase } from './plan'

export type Pipeline = NonNullable<Phase['pipeline']>
export type Change = 'added' | 'removed' | 'changed'
export interface Link { to: string; label: string }
export interface FlowNode { name: string; links: Link[]; change?: Change }
export type Graph = Map<string, FlowNode>
export interface Comparison { title: string; problem?: string; asIs: Graph; toBe: Graph }

// A pair of plain strings also works on servers that predate automatic layout.
// Only opt into this syntax via @flow. Saved, hand-drawn plans are still text.
function sections(source: string) {
  const groups = new Map<string, { problem?: string; nodes: Graph }>()
  let current: { problem?: string; nodes: Graph } | undefined
  for (const raw of source.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('@flow ')) {
      const title = line.slice(6).trim()
      if (groups.has(title)) throw new Error('Duplicate pipeline title: ' + title)
      if (groups.size >= 12) throw new Error('Split this pipeline into smaller phases')
      current = { nodes: new Map() }
      groups.set(title, current)
      continue
    }
    if (!current) throw new Error('Start both pipeline diagrams with @flow and a matching title')
    if (line.startsWith('! ') && !current.problem && !current.nodes.size) {
      current.problem = line.slice(2).trim()
      continue
    }
    // A chain is shorthand for consecutive unlabelled edges. A condition or
    // payload belongs to exactly one edge, never to an entire chain.
    const [path, label, extra] = line.split('|').map(s => s.trim())
    const names = path.split(/->|→/).map(s => s.trim())
    if (extra !== undefined || label === '' || (label && names.length !== 2) ||
        names.some(s => !s) || line.startsWith('! ') || names.length > 24) {
      throw new Error('Expected pipeline step, chain or From -> To | label: ' + line.slice(0, 100))
    }
    const nodes = current.nodes
    for (const name of names) {
      if (!nodes.has(name)) nodes.set(name, { name, links: [] })
      if (nodes.size > 24) throw new Error('Use a new @flow for more than 24 pipeline nodes')
    }
    for (let i = 1; i < names.length; i++) {
      const links = nodes.get(names[i - 1])!.links
      const edge = { to: names[i], label: label ?? '' }
      if (links.some(l => l.to === edge.to && l.label === edge.label)) continue
      if (links.length >= 8) throw new Error('Split a pipeline node with more than 8 exits')
      links.push(edge)
    }
  }
  return groups
}

export function parseFlows({ asIs, toBe }: Pipeline): Comparison[] | undefined {
  if (![asIs, toBe].some(s => /^@flow(?:\s|$)/.test(s.trimStart()))) return
  const before = sections(asIs), after = sections(toBe)
  if (before.size !== after.size) throw new Error('Use the same @flow titles on both sides of the pipeline')
  return Array.from(before, ([title, left]) => {
    const right = after.get(title)
    if (!right?.nodes.size || !left.nodes.size) throw new Error('Missing pipeline steps or unmatched @flow: ' + title)
    if (left.problem && right.problem && left.problem !== right.problem) {
      throw new Error('Give the pipeline problem once, under the AS-IS title: ' + title)
    }
    for (const node of left.nodes.values()) {
      if (!right.nodes.has(node.name)) node.change = 'removed'
    }
    for (const node of right.nodes.values()) {
      const old = left.nodes.get(node.name)
      if (!old) node.change = 'added'
      else if (old.links.length !== node.links.length || old.links.some(link =>
        !node.links.some(l => l.to === link.to && l.label === link.label))) node.change = 'changed'
    }
    return { title, problem: left.problem ?? right.problem, asIs: left.nodes, toBe: right.nodes }
  })
}
