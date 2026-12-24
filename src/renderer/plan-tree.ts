import type { Plan, PlanGroup } from '../shared/plan'
import { planSections, type PlanSection } from '../shared/plan-sections'
import { testLevel, type Work } from '../shared/work'
import type { TerminalSession } from '../shared/types'
import { isPlannedAgent, previewOrder } from '../shared/plan-order'

// Unassigned phases have stable plan IDs, not terminal or task IDs. Once the
// main agent links a child Task, the actual worker card takes its place.
export function plannedAgents(plan: Plan, work: Work) {
  const grouped = new Set(plan.groups?.flatMap(group => group.phaseIds.map(id => 'phase/' + id)))
  return planSections(plan, work.nodes, plan.taskId).filter(section =>
    isPlannedAgent(section, plan.taskId) || (section.taskId === plan.taskId && grouped.has(section.id)))
}

// A phase update or dispatch can precede the first Task update. These are
// display hints only. A finished turn or phase never unlocks a dependency.
export function treeProgress(work: Work, sessions: TerminalSession[], plan?: Plan | null): Work {
  const active = new Set<string>()
  for (const session of sessions) {
    if (session.taskId && session.agent && session.processStatus === 'running' && session.agentState === 'running') {
      active.add(session.taskId)
    }
  }
  if (plan?.status === 'confirmed') {
    for (const phase of plan.phases) {
      if (phase.taskId && phase.status === 'in_progress') active.add(phase.taskId)
    }
  }
  if (!active.size) return work
  return { ...work, nodes: work.nodes.map(node =>
    (node.worker || node.id === work.rootId) && node.planStatus === 'confirmed' && node.status === 'pending' && !node.waitingFor.length &&
    active.has(node.id) && !work.open.some(request => request.taskId === node.id)
      ? { ...node, status: 'in_progress' } : node) }
}

// An agent can pause for a native CLI prompt without filing a Task request.
// Overlay it on the saved progress so resolving the prompt restores that status.
export function treeWaiting(work: Work, sessions: TerminalSession[]) {
  const waiting = new Map<string, string>()
  for (const request of work.open) {
    if (!waiting.has(request.taskId)) waiting.set(request.taskId, request.kind === 'approval' ? '승인 대기' : '답변 대기')
  }
  for (const session of sessions) {
    if (session.taskId && session.agent && session.processStatus === 'running' && session.agentState === 'waiting' &&
        !waiting.has(session.taskId)) {
      waiting.set(session.taskId, '입력·승인 대기')
    }
  }
  return waiting
}

// Walk the published order even while only some of the phases have child
// Tasks. A worker owning multiple phases still has a single Plan screen.
export function agentOrder(plan: Plan | null | undefined, work: Work, planned: PlanSection[]) {
  const ids = new Set<string>()
  const pending = new Set(planned.map(s => s.id))
  const children = work.nodes.filter(n => n.id !== work.rootId)
  for (const phase of plan?.phases ?? []) {
    if (phase.taskId && children.some(n => n.id === phase.taskId)) ids.add(phase.taskId)
    else if (pending.has('phase/' + phase.id)) ids.add('phase/' + phase.id)
  }
  for (const worker of plan?.workers ?? []) {
    if (children.some(n => n.id === worker.taskId)) ids.add(worker.taskId)
  }
  for (const child of children) if (child.worker || child.hasOwnPlan) ids.add(child.id)
  return [...ids]
}

export function phasePlan(plan: Plan, section: PlanSection): Plan {
  return { ...plan, phases: plan.phases.filter(p => 'phase/' + p.id === section.id),
    prs: section.prs, tests: section.tests, workers: [] }
}

export function groupPlan(plan: Plan, group: PlanGroup): Plan {
  const phases = plan.phases.filter(p => group.phaseIds.includes(p.id))
  const sections = planSections(plan, [], plan.taskId).filter(s => phases.some(p => s.id === 'phase/' + p.id))
  const commits = new Set(sections.flatMap(s => s.prs.flatMap(pr => pr.commits.map(c => c.id))))
  const prs = plan.prs.map(pr => pr.id === group.prId ? pr : { ...pr, commits: pr.commits.filter(c => commits.has(c.id)) })
    .filter(pr => pr.id === group.prId || pr.commits.length)
  return { ...plan, goal: group.title, approach: group.summary ?? '', phases, prs,
    groups: [group], dev: undefined, tests: sections.flatMap(s => s.tests).filter(test => testLevel(test) === 'unit'),
    workers: plan.workers.filter(w => phases.some(p => p.taskId === w.taskId)) }
}

export type Step = {
  id: string
  deps: string[]
  node?: Work['nodes'][number]
  section?: PlanSection
  known: boolean
  merge?: boolean
  group?: { title: string; schedule: Schedule }
}

type Schedule = { rows: Step[][]; labels: Map<string, string>; preview: boolean }

export function stepState(step: Step, waiting: Map<string, string>) {
  const members = step.group?.schedule.rows.flat() ?? [step]
  const statuses = members.map(member => member.node?.status ?? member.section!.status)
  const prompt = members.map(member => waiting.get(member.id)).find(Boolean)
  const status = prompt ? 'waiting' : statuses.includes('blocked') ? 'blocked' :
    statuses.includes('in_progress') ? 'in_progress' : statuses.every(s => s === 'completed') ? 'completed' : 'pending'
  return { status, prompt } as const
}

// Use one graph for planned work and live Tasks, keyed by stable phase IDs
// until the worker is linked. Only real dependency edges advance a stage.
export function executionRows(nodes: Work['nodes'], sections: PlanSection[], plan?: Plan | null) {
  const preview = plan && previewOrder(plan)
  const steps = new Map<string, Step>()
  for (const node of nodes) steps.set(node.id, { id: node.id, node, deps: node.worker?.dependsOn ?? [], known: !!node.worker })
  const phaseKeys = new Map(plan?.phases.map(p => [p.id, p.taskId ?? 'phase/' + p.id]))
  for (const section of sections) {
    const phase = plan?.phases.find(p => 'phase/' + p.id === section.id)
    const order = phase && (phase.dependsOn ?? preview?.get(phase.id))
    steps.set(section.id, { id: section.id, section, known: !!order,
      deps: (order ?? []).map(id => phaseKeys.get(id) ?? 'phase/' + id) })
  }
  const ordered = [...new Set([...phaseKeys.values(), ...steps.keys()])].flatMap(id => steps.get(id) ?? [])
  if (!plan?.groups?.length) return layoutRows(ordered, !!preview)

  // Contract each group into one outer vertex. Its outgoing edges start
  // after the entire group, even if a dependency names a single member.
  const owners = new Map<string, string>()
  const groups = new Map<string, { title: string; members: Step[] }>()
  for (const group of plan.groups) {
    const key = 'group/' + group.id
    const members = group.phaseIds.flatMap(id => {
      const member = steps.get(phaseKeys.get(id) ?? '')
      if (!member) return []
      owners.set(member.id, key)
      return [{ ...member, merge: group.mergePhaseId === id }]
    })
    groups.set(key, { title: group.title, members })
  }
  const external = (id: string) => owners.get(id) ?? id
  const outer = new Map<string, Step>()
  for (const step of ordered) {
    const id = external(step.id)
    if (outer.has(id)) continue
    const group = groups.get(id)
    if (!group) {
      outer.set(id, { ...step, deps: [...new Set(step.deps.map(external))] })
      continue
    }
    const { members, title } = group
    const deps = new Set(members.flatMap(m => m.deps.map(external)))
    deps.delete(id)
    const inner = members.map(m => ({ ...m, deps: m.deps.filter(dep => owners.get(dep) === id) }))
    outer.set(id, { id, deps: [...deps], known: members.every(m => m.known),
      group: { title, schedule: layoutRows(inner, !!preview) } })
  }
  return layoutRows([...outer.values()], !!preview)
}

function layoutRows(ordered: Step[], preview: boolean): Schedule {
  const steps = new Map(ordered.map(step => [step.id, step]))
  const depth = new Map<string, number>()
  function rank(step: Step): number {
    if (!depth.has(step.id)) {
      depth.set(step.id, 0)
      const parents = step.deps.flatMap(id => steps.get(id) ?? [])
      depth.set(step.id, parents.length ? 1 + Math.max(...parents.map(rank)) : 0)
    }
    return depth.get(step.id)!
  }
  const rows: Step[][] = []
  const labels = new Map<string, string>()
  for (const step of ordered) {
    labels.set(step.id, String(labels.size + 1).padStart(2, '0'))
    const row = rows[rank(step)] ??= []
    row.push(step)
  }
  return { rows, labels, preview }
}

export function treeEdges(rows: Step[][], tail: string[] = []) {
  const steps = rows.flat()
  const edges: { from?: string; to: string }[] = []
  for (const step of steps) {
    if (!step.deps.length) edges.push({ to: step.id })
    for (const from of step.deps) edges.push({ from, to: step.id })
  }
  if (tail.length) {
    const predecessors = new Set(steps.flatMap(s => s.deps))
    let ends = steps.filter(s => !predecessors.has(s.id)).map(s => s.id)
    for (const to of tail) {
      if (!ends.length) edges.push({ to })
      for (const from of ends) edges.push({ from, to })
      ends = [to]
    }
  }
  return edges
}
