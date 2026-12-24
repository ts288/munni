import type { Phase, Plan } from './plan'
import type { PlanSection } from './plan-sections'
import { testLevel } from './work'

export function isPlannedAgent(section: PlanSection, owner: string) {
  return section.id.startsWith('phase/') && section.taskId === owner &&
    (!!section.prs.length || !section.tests.length || section.tests.some(test => testLevel(test) === 'unit'))
}

// Older plans sometimes describe the waves only in a numbered work-order
// paragraph. Show a preview only when every phase occurs exactly once, in
// order, and every multi-item sentence explicitly says it runs in parallel.
// This is a display hint. The main agent must verify the edges before binding.
export function previewOrder(plan: Pick<Plan, 'phases' | 'approach' | 'workers'>): Map<string, string[]> | undefined {
  if (plan.workers.length || plan.phases.some(p => p.taskId || p.dependsOn)) return
  const order = plan.approach?.split('\n').find(line => /^\s*작업 순서\s*[·:：]/.test(line))
  if (!order || /병렬 불가|병행 불가|하지 않|수 없|미정|불확실/.test(order)) return
  const rows = order.split(/[.!?。]/).map(s => s.trim()).filter(Boolean)
  const result = new Map<string, string[]>()
  let before: string[] = []
  for (const line of rows) {
    const refs = [...line.matchAll(/\((\d+)\)/g)]
    if (!refs.length || (refs.length > 1 && !/병행|병렬|동시에/.test(line))) return
    const group: string[] = []
    for (const match of refs) {
      const phase = plan.phases[result.size]
      if (!phase || Number(match[1]) !== result.size + 1 ||
          Number(phase.title.match(/^\s*(\d+)\s*[·.:)]/)?.[1]) !== Number(match[1])) return
      result.set(phase.id, before)
      group.push(phase.id)
    }
    before = group
  }
  if (result.size === plan.phases.length && result.size > 1) return result
}

export function validatePhaseOrder(phases: Phase[]) {
  const all = new Map(phases.map(p => [p.id, p]))
  const done = new Set<string>()
  const path = new Set<string>()
  function visit(phase: Phase) {
    if (done.has(phase.id)) return
    if (path.has(phase.id)) throw new Error('Phase dependency cycle at ' + phase.id)
    path.add(phase.id)
    if (phase.dependsOn && new Set(phase.dependsOn).size !== phase.dependsOn.length) throw new Error('Duplicate phase dependency')
    for (const id of phase.dependsOn ?? []) {
      const dep = all.get(id)
      if (!dep) throw new Error('Unknown phase dependency ' + id)
      visit(dep)
    }
    path.delete(phase.id)
    done.add(phase.id)
  }
  phases.forEach(visit)
}
