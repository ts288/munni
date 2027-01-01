import { branchRole, discussionPath, isWorkRequest, type Branch, type Discussion } from '../shared/discussion'
import type { Phase, Plan } from '../shared/plan'

// Dependency edges move from phase IDs to worker IDs on assignment. Never
// interpret two unassigned phases as belonging to the same worker.
export function phaseNeighbors(plan: Plan, phases: Phase[]) {
  const ids = new Set(phases.map(p => p.id))
  const workers = new Map(plan.workers.map(w => [w.taskId, w]))
  const byWorker = Map.groupBy(plan.phases, phase => phase.taskId)
  const before = new Set<string>(), after = new Set<string>()
  for (const target of plan.phases) {
    const worker = target.taskId ? workers.get(target.taskId) : undefined
    const dependencies = target.dependsOn ?? worker?.dependsOn.flatMap(id => byWorker.get(id)?.map(p => p.id) ?? []) ?? []
    for (const source of dependencies) {
      if (ids.has(target.id) && !ids.has(source)) before.add(source)
      if (ids.has(source) && !ids.has(target.id)) after.add(target.id)
    }
  }
  return { before: plan.phases.filter(p => before.has(p.id)), after: plan.phases.filter(p => after.has(p.id)) }
}

// Pre-link drafts only. Suggest topics from the author's agreement, never
// save inferred links, use them for assignment, or infer a decision from prose.
function terms(text: string) {
  return new Set(Array.from(text.toLowerCase().matchAll(/(?=([\p{L}\p{N}]{2}))/gu), m => m[1]))
}

function candidates(phase: Phase, topics: Branch[]) {
  const words = terms(phase.title + ' ' + (phase.summary ?? ''))
  const ranked = topics.map(topic => {
    const other = terms([topic.title, ...topic.summary].join(' '))
    let common = 0
    for (const word of other) if (words.has(word)) common++
    const score = common < 3 ? 0 : common / Math.sqrt(words.size * other.size)
    return { topic, score }
  })
  const best = Math.max(0, ...ranked.map(r => r.score))
  return ranked.filter(r => r.score >= Math.max(.18, best * .8)).map(r => r.topic.id)
}

export function phaseDiscussion(tree: Discussion, plan: Plan, phases: Phase[]) {
  if (tree.taskId !== plan.taskId) return
  const byId = new Map(tree.nodes.map(n => [n.id, n]))
  const resolve = (ids?: string[]) => ids?.flatMap(id => byId.get(id) ?? []) ?? []
  const current = byId.get(tree.currentId)!
  const agreement = branchRole(current) === 'agreement' ? current : tree.nodes.findLast(n => branchRole(n) === 'agreement')
  const topics = resolve(agreement?.relatedIds).filter(n => branchRole(n) === 'decision')
  const linked = new Set<Branch>()
  const requests = new Set<Branch>()
  let suggested = false
  const sources = new Set(phases)
  for (const group of plan.groups ?? []) {
    if (!phases.some(p => p.id === group.mergePhaseId && p.discussionIds === undefined)) continue
    for (const phase of plan.phases) if (group.phaseIds.includes(phase.id)) sources.add(phase)
  }
  for (const phase of sources) {
    const ids = phase.discussionIds ?? candidates(phase, topics)
    if (ids.length && phase.discussionIds === undefined) suggested = true
    for (const n of resolve(ids)) {
      if (!isWorkRequest(n)) linked.add(n)
      else {
        requests.add(n)
        for (const branch of resolve(n.relatedIds)) linked.add(branch)
      }
    }
  }
  const related = new Set(linked)
  for (const n of linked) {
    if (topics.includes(n)) for (const child of resolve(n.relatedIds)) related.add(child)
  }
  for (const n of tree.nodes) {
    if (isWorkRequest(n) && resolve(n.relatedIds).some(b => related.has(b))) requests.add(n)
  }
  // Follow a revisit to this topic, without adopting the last leaf as the
  // explanation for every other task or changing the saved current position.
  const revisit = discussionPath(tree).some(n => related.has(n)) && !linked.has(current)
  const branches = [...linked]
  if (revisit) branches.unshift(current)
  return { suggested, branches, related, requests: tree.nodes.filter(n => requests.has(n)) }
}
