import { hasPhaseDetail, type Phase, type PlanContent, type PrPlan, type TestPlan } from './plan'
import type { Task, TaskStatus } from './types'
import { testOwner } from './work'

export interface PlanSection extends Pick<Phase, 'summary' | 'pipeline'> {
  id: string
  title: string
  taskId: string
  status: TaskStatus
  body: string
  tests: TestPlan[]
  prs: PrPlan[]
}

// A phase can be implemented by the main agent or a delegated worker. Only
// use explicit links or a unique owner, never infer a link from array position.
export function planSections(plan: PlanContent & { taskId: string }, nodes: Task[], selected: string): PlanSection[] {
  const root = selected === plan.taskId
  const workers = plan.workers.filter(w => root || w.taskId === selected)
  const phases = plan.phases ?? []
  const detailed = phases.some(hasPhaseDetail)
  const sections: PlanSection[] = []
  const byOwner = new Map<string, PlanSection[]>()
  const linked = new Map<string, PlanSection>()
  const unassigned = new Map<string, PlanSection>()
  const owners = new Map(workers.flatMap(w => w.commitIds.map(id => [id, w.taskId] as const)))

  function add(taskId: string, phase?: Phase) {
    const node = nodes.find(n => n.id === taskId)
    const worker = workers.find(w => w.taskId === taskId)
    const section: PlanSection = {
      id: phase ? 'phase/' + phase.id : 'task/' + taskId,
      title: phase?.title ?? (byOwner.has(taskId) ? 'Other · ' : '') + (node?.title ?? worker?.role ?? plan.goal),
      taskId, status: phase?.status ?? node?.status ?? 'pending',
      summary: phase?.summary, pipeline: phase?.pipeline,
      body: phase?.implementation ?? '', tests: [], prs: [],
    }
    sections.push(section)
    if (phase) {
      const list = byOwner.get(taskId) ?? []
      list.push(section)
      byOwner.set(taskId, list)
      for (const id of [...(phase.commitIds ?? []), ...(phase.testIds ?? [])]) linked.set(id, section)
    } else unassigned.set(taskId, section)
    return section
  }
  function owner(taskId: string) {
    const matches = byOwner.get(taskId)
    if (matches?.length === 1) return matches[0]
    return unassigned.get(taskId) ?? add(taskId)
  }

  for (const phase of phases) {
    if (!root && phase.taskId !== selected) continue
    if (detailed || !workers.length) add(phase.taskId ?? plan.taskId, phase)
  }
  for (const worker of workers) if (!byOwner.has(worker.taskId)) add(worker.taskId)

  for (const pr of plan.prs) {
    const groups = new Map<PlanSection, PrPlan>()
    for (const commit of pr.commits) {
      const target = linked.get(commit.id) ?? owner(owners.get(commit.id) ?? plan.taskId)
      const group = groups.get(target) ?? { ...pr, commits: [] }
      group.commits.push(commit)
      groups.set(target, group)
    }
    if (!pr.commits.length) groups.set(owner(selected), pr)
    for (const [section, group] of groups) section.prs.push(group)
  }
  for (const test of plan.tests) {
    const taskId = testOwner(plan, test, plan.taskId)
    const commitSection = test.commitId ? linked.get(test.commitId) : undefined
    const target = linked.get(test.id) ?? (commitSection?.taskId === taskId ? commitSection : owner(taskId))
    target.tests.push(test)
  }
  if (!sections.length) owner(selected)
  for (const section of sections) {
    if (section.body) continue
    const node = nodes.find(n => n.id === section.taskId)
    const worker = workers.find(w => w.taskId === section.taskId)
    const commits = section.prs.flatMap(pr => pr.commits)
    const scope = [...new Set([...(worker?.files ?? []), ...commits.flatMap(c => c.plannedFiles)])]
    const phaseOnly = section.id.startsWith('phase/') && section.taskId === plan.taskId
    section.body = [...new Set([worker?.role, phaseOnly ? '' : node?.description, ...commits.flatMap(c => c.changes),
      scope.length ? scope.join(', ') : '', !phaseOnly && !worker && !detailed && sections.length === 1 ? plan.approach : '',
    ].filter(Boolean))].join('\n\n')
  }
  return sections
}
