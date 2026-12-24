import { randomUUID } from 'node:crypto'
import type { Plan } from '../shared/plan'
import { isPlannedAgent } from '../shared/plan-order'
import { planSections } from '../shared/plan-sections'
import { testLevel } from '../shared/work'

// Only execution metadata can be supplied at confirmation. IDs, scope, tests,
// models, existing workers and all prose come from the exact reviewed revision.
export function prepareAssignments(plan: Plan, dependencies?: Record<string, string[]>) {
  const grouped = new Set(plan.groups?.flatMap(g => g.phaseIds.map(id => 'phase/' + id)))
  const sections = planSections(plan, [], plan.taskId).filter(s => grouped.has(s.id) || isPlannedAgent(s, plan.taskId))
  const pending = plan.phases.filter(p => !p.taskId && p.status !== 'completed' &&
    (p.execution || p.dependsOn || (dependencies && Object.hasOwn(dependencies, p.id))) &&
    sections.some(section => section.id === 'phase/' + p.id))
  if (dependencies !== undefined) {
    if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies) ||
        Object.keys(dependencies).some(id => !pending.some(p => p.id === id && !p.dependsOn))) {
      throw new Error('Only supply dependencies for unassigned phases without declared prerequisites')
    }
  }
  const ids = new Map(plan.phases.map(phase => [phase.id, phase.taskId]))
  const children = pending.map(phase => {
    const id = randomUUID()
    ids.set(phase.id, id)
    return { id, title: phase.title, description: phase.summary ?? phase.title }
  })
  for (const phase of pending) {
    const taskId = ids.get(phase.id)!
    const order = phase.dependsOn ?? (dependencies && Object.hasOwn(dependencies, phase.id) ? dependencies[phase.id] : undefined)
    if (order === undefined && pending.length + plan.workers.length > 1) {
      throw new Error('Verify the reviewed order and provide --dependencies for phase ' + phase.id + ' ([] if independent)')
    }
    if (order !== undefined && (!Array.isArray(order) || order.some(id => typeof id !== 'string'))) {
      throw new Error('Expected arrays of phase IDs in --dependencies')
    }
    const dependsOn = (order ?? []).flatMap(id => {
      const dependency = ids.get(id)
      if (dependency) return [dependency]
      if (plan.phases.some(p => p.id === id && p.status === 'completed')) return []
      throw new Error('Unknown or unassigned prerequisite phase ' + id)
    })
    const section = sections.find(section => section.id === 'phase/' + phase.id)!
    const commits = section.prs.flatMap(pr => pr.commits)
    const units = section.tests.filter(t => testLevel(t) === 'unit')
    for (const test of units) if (!test.commitId) test.taskId = taskId
    phase.taskId = taskId
    delete phase.dependsOn
    phase.testIds = units.map(t => t.id)
    plan.workers.push({ taskId, role: phase.summary ?? phase.title, dependsOn,
      commitIds: commits.map(c => c.id), files: [...new Set(commits.flatMap(c => c.plannedFiles))] })
  }
  return children
}
