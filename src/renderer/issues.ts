import type { CommitLink, RequestBoard, RequestItem, RequestState } from '../shared/requests'

export function rememberBoard(boards: Record<string, RequestBoard>, next: RequestBoard) {
  if (boards[next.tabId]?.revision > next.revision) return boards
  return { ...boards, [next.tabId]: next }
}

export type Filter = 'all' | RequestState
export const latest = (item: RequestItem) => item.turns.at(-1)!
export function matches(item: RequestItem, filter: Filter) {
  const turn = latest(item)
  return filter === 'all' || turn.status === filter
}

export function issueList(
  board: RequestBoard | undefined,
  filter: Filter,
  search: string,
  collapsed: string[],
  selection?: string
) {
  const items = board?.items ?? []
  const query = search.trim().toLocaleLowerCase()
  const buckets = new Map<string, RequestItem[]>()
  for (const group of board?.groups ?? []) buckets.set(group.id, [])
  for (const item of items) {
    const key = item.groupId && buckets.has(item.groupId) ? item.groupId : ''
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key)!.push(item)
  }
  const sections = Array.from(buckets, ([id, all]) => {
    const rows = all.filter(
      item =>
        matches(item, filter) &&
        (!query ||
          [item.title, ...item.turns.flatMap(turn => [turn.subject, turn.summary])].some(text =>
            text?.toLocaleLowerCase().includes(query)
          ))
    )
    rows.sort(
      (a, b) =>
        Number(latest(a).status === 'completed') - Number(latest(b).status === 'completed') ||
        latest(b).at - latest(a).at
    )
    return {
      id,
      all,
      rows,
      closed: !query && collapsed.includes(id),
      recent: Math.max(0, ...all.map(item => latest(item).at)),
    }
  })
    .filter(section => section.rows.length || (!query && filter === 'all'))
    .sort((a, b) => Number(!a.id) - Number(!b.id) || b.recent - a.recent)
  const visible = sections.flatMap(section => (section.closed ? [] : section.rows))
  return { items, sections, visible, selected: visible.find(item => item.id === selection) ?? visible.at(0) }
}

export function commitIndex(board?: RequestBoard) {
  const byTurn = new Map<string, CommitLink[]>()
  const byCommit = new Map<string, CommitLink>()
  const owners = new Map<string, RequestItem>()
  const counts = new Map<string, number>()
  for (const item of board?.items ?? []) for (const turn of item.turns) owners.set(turn.id, item)
  for (const link of board?.commitLinks ?? []) {
    const key = link.repoId + ':' + link.sha
    if (byCommit.has(key)) continue
    byCommit.set(key, link)
    if (!link.requestId) continue
    const item = owners.get(link.requestId)
    if (!item) continue
    const list = byTurn.get(link.requestId) ?? []
    list.push(link)
    byTurn.set(link.requestId, list)
    counts.set(item.id, (counts.get(item.id) ?? 0) + 1)
  }
  return { byTurn, byCommit, owners, count: (id: string) => counts.get(id) ?? 0 }
}
