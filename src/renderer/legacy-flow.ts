import type { Change, Comparison, Graph, Pipeline } from '../shared/plan-flow'

// Accept only the old skill's vertical boxes, two-way decisions and explicit
// endpoints. An unknown connector must leave the original diagram intact.
const marks = new Map<string, Change>([['[+]', 'added'], ['[~]', 'changed']])

function readColumn(source: string, after = false): Graph | undefined {
  const lines = source.split('\n').map(s => s.trim())
  if (lines.some(line => line.length > 512)) return
  const nodes: Graph = new Map()
  let previous: string | undefined, condition = '', loop = ''
  let bypass: { from: string; label: string } | undefined
  let merge = false
  for (let i = 0; i < lines.length; ) {
    let change: Change | undefined
    let rail = Boolean(loop || (bypass && !merge))
    const take = () => {
      let row = lines[i++] ?? ''
      // Strip a right-hand rail only while traversing a known side path.
      if (rail) row = row.replace(/ +│$/, '')
      return row.replace(/\s*(\[[+~-]\])$/, marker => {
        if (after) change = marks.get(marker.trim())
        return ''
      })
    }
    const head = take()
    const end = /^\(([^()]+)\)$/.exec(head)
    let name: string, side = '', next = ''
    if (end) {
      if (i !== lines.length || !previous) return
      name = end[1]
    } else if (/^┌─+┐$/.test(head)) {
      const body = /^│([^│]+)│(◀─+┐)?$/.exec(take())
      rail = rail || !!body?.[2]
      if (!body || !/^└─+┬─+┘$/.test(take())) return
      name = body[1].trim()
      if (body[2]) {
        if (loop) return
        loop = name
      }
    } else if (/^╱─+╲$/.test(head)) {
      const branch = /^╱([^╲]+)╲─+(.*)$/.exec(take())
      rail = !!branch?.[2].endsWith('┐')
      if (!branch || !/^╲\s+╱$/.test(take()) || !/^╲─+┬─+╱$/.test(take())) return
      name = branch[1].trim()
      side = branch[2].trim()
      next = /^│\s+(.+)$/.exec(take())?.[1].trim() ?? ''
      if (!next || !side) return
    } else return

    if (!name || nodes.has(name) || nodes.size >= 32) return
    nodes.set(name, { name, links: [], change })
    if (previous) nodes.get(previous)!.links.unshift({ to: name, label: condition })
    if (merge && bypass) {
      nodes.get(bypass.from)!.links.push({ to: name, label: bypass.label })
      bypass = undefined
      merge = false
    }
    if (side) {
      const exit = /^(.+?)─+▶\s*\(([^()]+)\)$/.exec(side)
      const turn = /^(.+?)─+([┘┐])$/.exec(side)
      if (exit) {
        const to = exit[2].trim()
        if (!to || nodes.has(to)) return
        nodes.set(to, { name: to, links: [] })
        nodes.get(name)!.links.push({ to, label: exit[1].trim() })
      } else if (turn?.[2] === '┘' && loop) {
        nodes.get(name)!.links.push({ to: loop, label: turn[1].trim() })
        loop = ''
      } else if (turn?.[2] === '┐' && !bypass) {
        bypass = { from: name, label: turn[1].trim() }
      } else return
    }
    previous = name
    condition = next
    if (end) return !loop && !bypass ? nodes : undefined
    if (bypass && /^├◀─+┘$/.test(lines[i])) {
      merge = true
      i++
    }
    if (take() !== '▼') return
  }
}

export function legacyFlows({ asIs, toBe }: Pipeline): Comparison[] | undefined {
  if (!asIs.includes('┌') || !toBe.includes('┌')) return
  const split = (s: string) => s.trim().split(/\n[ \t]*\n/)
  const left = split(asIs), right = split(toBe)
  if (left.length !== right.length || left.length > 12) return
  const pairs: Comparison[] = []
  for (let i = 0; i < left.length; i++) {
    const before = readColumn(left[i]), after = readColumn(right[i], true)
    if (!before || !after) return
    const title = [...before.keys()].find(name => after.has(name)) ?? '처리 흐름 ' + (i + 1)
    pairs.push({ title, asIs: before, toBe: after })
  }
  return pairs
}
