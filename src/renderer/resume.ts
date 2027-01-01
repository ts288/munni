import type { Plan } from '../shared/plan'
import type { Work, WorkNode } from '../shared/work'

// Assignment status has the same authority here as in the Tree. A phase
// may still have its initial status long after its assigned Task completed.
export function progressSteps(work: Work, plan: Plan, node: WorkNode) {
  const statuses = new Map(work.nodes.map(n => [n.id, n.status]))
  const main = node.id === work.rootId || node.id === plan.taskId
  const phases = plan.phases?.filter(p => main || p.taskId === node.id)
  if (phases?.length) {
    return phases.map(p => ({ id: p.id, title: p.title,
      status: p.taskId && p.taskId !== plan.taskId ? statuses.get(p.taskId) ?? p.status : p.status }))
  }
  const workers = plan.workers?.filter(w => main || w.taskId === node.id)
  if (workers?.length) return workers.map(w => ({
    id: w.taskId, title: w.role, status: statuses.get(w.taskId) ?? 'pending' as const,
  }))
  return plan.prs?.flatMap(pr => pr.commits.map(c => ({ id: c.id, title: c.message, status: c.status }))) ?? []
}

export function selectedChecks(work: Work, plan: Plan, node: WorkNode, integration = false) {
  const ids = new Set(plan.tests?.map(t => t.id))
  return work.checks.filter(c => c.planTaskId === plan.taskId && ids.has(c.id) &&
    (integration ? c.level === 'integration' : node.id === plan.taskId || c.taskId === node.id))
}

export function resumeNotes(work: Work, node: WorkNode, plan?: Plan, scoped = false, visible: (e: Work['events'][number]) => boolean = () => true) {
  const root = node.id === work.rootId
  const ids = new Set(scoped ? plan?.phases?.map(p => p.taskId).filter(Boolean) :
    root ? work.nodes.map(n => n.id) : [node.id])
  // Don't substitute a sibling's history for an unassigned phase.
  const scope = work.nodes.filter(n => ids.has(n.id))
  const recent = work.events.filter(e => ids.has(e.taskId) && visible(e))
  const decisions = recent.filter(e => e.kind === 'decision')
  const updates = recent.filter(e => e.kind === 'progress' || e.kind === 'change' || e.kind === 'deviation')
  for (const task of scope) {
    if (task.lastDecision && visible(task.lastDecision)) decisions.push(task.lastDecision)
    if (task.lastUpdate && visible(task.lastUpdate)) updates.push(task.lastUpdate)
  }
  const newest = (events: Work['events']) => events.sort((a, b) => b.seq - a.seq)[0]
  const turns = (work.conversations ?? work.events)
    .filter(e => ids.has(e.taskId) && visible(e) && (e.kind === 'turn' || e.kind === 'discussion'))
  const decision = newest(decisions) ?? recent.findLast(e => e.kind === 'resolution')
  return { turns, recent, decision, update: newest(updates) }
}
