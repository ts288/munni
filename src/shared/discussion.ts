export const branchRoles = ['question', 'verification', 'alternative', 'decision', 'agreement'] as const

export interface Branch {
  id: string
  parentId: string | null
  kind: string
  title: string
  role?: typeof branchRoles[number]
  question?: string
  caption?: string
  mapSummary?: string
  relatedIds?: string[]
  summary: string[]
  details: { title: string; items: string[] }[]
}

export interface Discussion {
  taskId: string
  worktreeId: string
  revision: number
  currentId: string
  nodes: Branch[]
  history: { at: number; revision: number; previous: Branch; reason: string }[]
}

export interface DiscussionEdit {
  node?: Branch
  currentId?: string
  reason?: string
}

// Explicit record type in the existing, revisioned branch format. Titles and
// captions are user text and never determine whether a row is a request.
export function isWorkRequest(node: Branch) {
  return node.kind === 'work-request'
}

// Keep insertion order. A request may span several paths and multiple
// requests may share a decision. The root and overall agreement are global.
export function requestedWork(tree: Discussion, selected: Branch) {
  const requests = tree.nodes.filter(isWorkRequest)
  if (!requests.length) return []
  const byId = new Map(tree.nodes.map(n => [n.id, n]))
  const path = new Set(discussionPath(tree, selected.id).map(n => n.id))
  const global = selected === tree.nodes[0] || branchRole(selected) === 'agreement'
  const descendants = new Set<string>()
  if (!global) {
    descendants.add(selected.id)
    for (const node of tree.nodes) {
      if (node.parentId && descendants.has(node.parentId) && branchRole(node) !== 'agreement')
        descendants.add(node.id)
    }
  }
  const rows = requests.map(request => {
    const links = (request.relatedIds ?? []).flatMap(id => byId.get(id) ?? [])
    const active = !global && links.some(n => path.has(n.id) || descendants.has(n.id))
    return { request, links, active }
  })
  // A topic summary groups several independent decisions under the goal.
  if (!global && !rows.some(row => row.active) && branchRole(selected) === 'decision') {
    const sources = new Set(selected.relatedIds)
    for (const row of rows) row.active = row.links.some(n => sources.has(n.id))
  }
  return rows
}

// Stored parents are immutable. An overall agreement in older trees could
// follow a single leaf even though it summarizes several independent topics.
export function discussionBranches(tree: Discussion): Branch[] {
  const root = tree.nodes[0]
  return tree.nodes.filter(n => !isWorkRequest(n)).map(n => n !== root && branchRole(n) === 'agreement' && n.parentId !== root.id
    ? { ...n, parentId: root.id } : n)
}

export function discussionPath(tree: Discussion, end = tree.currentId) {
  const byId = new Map(tree.nodes.map(node => [node.id, node]))
  const path: Branch[] = []
  let node = byId.get(end)
  while (node && path.length < tree.nodes.length) {
    path.push(node)
    if (!node.parentId) break
    node = branchRole(node) === 'agreement' ? tree.nodes[0] : byId.get(node.parentId)
  }
  return path.reverse()
}

// Older trees have display labels only. Do not infer decisions from message text.
export function branchRole(node: Branch) {
  return node.role ?? (node.kind === '확정' ? 'agreement' : node.kind === '결정' ? 'decision' : undefined)
}

export function discussionStatus(node: Branch) {
  return branchRole(node) === 'agreement' ? '작업 의도 확정 · 계획 등록 전' : '계획 작성 중'
}

export function relatedBranches(tree: Discussion, selected: Branch) {
  if (selected.relatedIds?.length) {
    const byId = new Map(tree.nodes.map(n => [n.id, n]))
    return selected.relatedIds.flatMap(id => byId.get(id) ?? [])
  }
  // In older summaries final agreement was a child of the goal, beside every
  // topic. Offer the actual topics without manufacturing a chain between them.
  const agreement = branchRole(selected) === 'agreement'
  const parent = agreement ? tree.nodes[0].id : selected.id
  return discussionBranches(tree).filter(n => n.parentId === parent && n.id !== selected.id &&
    (!agreement || branchRole(n) !== 'agreement'))
}
