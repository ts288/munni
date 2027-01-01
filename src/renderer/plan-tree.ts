import type { Plan, PlanGroup } from '../shared/plan'
import { workStage } from '../shared/context-recovery'
import { planSections, type PlanSection } from '../shared/plan-sections'
import { testLevel, type Work } from '../shared/work'
import type { TerminalSession } from '../shared/types'
import { isPlannedAgent, previewOrder } from '../shared/plan-order'
import { sessionState } from './workspace'

// Unassigned phases have stable plan IDs, not terminal or task IDs. Once the
// main agent links a child Task, the actual worker card takes its place.
export function plannedAgents(plan: Plan, work: Work) {
  const grouped = new Set(plan.groups?.flatMap(group => group.phaseIds.map(id => 'phase/' + id)))
  return planSections(plan, work.nodes, plan.taskId).filter(section =>
    isPlannedAgent(section, plan.taskId) || (section.taskId === plan.taskId && grouped.has(section.id)))
}

// The journal and worker snapshots span workspaces and plan revisions.
// Keep local history available, but only surface current results on cards.
export function workspaceProgress(work: Work, plan?: Plan | null, workspaceId?: string): Work {
  const visible = (e: { workspaceId?: string }) => !workspaceId || !e.workspaceId || e.workspaceId === workspaceId
  const boundary = work.discussion && plan?.taskId === work.rootId ? plan.history?.at(-1)?.at : undefined
  const current = (at?: number) => !boundary || (at != null && at >= boundary)
  const events = work.events.filter(visible)
  const nodes = work.nodes.map(node => {
    const update = node.lastUpdate && visible(node.lastUpdate) ? node.lastUpdate :
      events.findLast(e => e.taskId === node.id && ['change', 'progress', 'deviation'].includes(e.kind))
    const nextWorkspace = node.nextWorkspaceId ?? (node.next === node.lastUpdate?.next ? node.lastUpdate?.workspaceId : undefined)
    return { ...node,
      lastUpdate: current(update?.at) ? update : undefined,
      report: current(node.report?.at) ? node.report : undefined,
      next: current(node.nextAt) && visible({ workspaceId: nextWorkspace }) ? node.next : undefined }
  })
  return { ...work, nodes, events, open: work.open.filter(visible) }
}

// A phase update or dispatch can precede the first Task update. These are
// display hints only. A finished turn or phase never unlocks a dependency.
export function treeProgress(work: Work, sessions: TerminalSession[], plan?: Plan | null): Work {
  if (work.discussion && plan?.taskId === work.rootId) {
    const stage = workStage(work, plan)
    // Retained workers can still be active in an older revision. Do not turn
    // that activity into progress for the plan currently awaiting approval.
    if (stage === 'planning' || stage === 'review' || stage === 'confirmed')
      return { ...work, nodes: work.nodes.map(n => n.id === work.rootId || n.worker ? { ...n, status: 'pending' } : n) }
  }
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
  // A verified handoff is tied to this completed plan version. It can arrive
  // before the parent Task's own status changes. Keep the stored Task untouched.
  const handoff = work.nodes.find(n => n.id === work.rootId && n.outcome)
  if (!active.size && !handoff) return work
  return { ...work, nodes: work.nodes.map(node =>
    node === handoff ? { ...node, status: 'completed' } :
    (node.worker || node.id === work.rootId) && node.planStatus === 'confirmed' && node.status === 'pending' && !node.waitingFor.length &&
    (node.worker || node.implementation || plan?.phases?.some(p => p.status === 'in_progress')) &&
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
    if (session.taskId && session.agent && sessionState(session) === 'waiting' && !waiting.has(session.taskId)) {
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
  tabTitle?: string
  group?: { title: string; schedule: Schedule }
}

export type RepositoryColumn = { id: string; title: string; members: Step[] }
type Schedule = { rows: Step[][]; labels: Map<string, string>; preview: boolean; repositories?: RepositoryColumn[] }

export function stepState(step: Step, waiting: Map<string, string>) {
  return memberState(step.group?.schedule.rows.flat() ?? [step], waiting)
}

export function memberState(members: Step[], waiting: Map<string, string>) {
  const statuses = members.map(member => member.node?.status ?? member.section!.status)
  const prompt = members.map(member => waiting.get(member.id)).find(Boolean)
  const status = prompt ? 'waiting' : statuses.includes('blocked') ? 'blocked' :
    statuses.includes('in_progress') ? 'in_progress' : statuses.every(s => s === 'completed') ? 'completed' : 'pending'
  return { status, prompt } as const
}

// Visual membership is independent of the execution graph. A path through
// app -> server -> app must keep all three steps and both real edges.
function repositoryColumns(plan: Plan, steps: Step[], phaseKeys: Map<string, string>) {
  const byPr = new Map(plan.prs.map(pr => [pr.id, pr.repository]))
  const byCommit = new Map(plan.prs.flatMap(pr => pr.commits.map(c => [c.id, pr.repository] as const)))
  const owners = new Map(steps.map(step => [step.id, new Set<string>()]))
  function link(id: string, repo?: string) {
    if (repo) owners.get(id)?.add(repo)
  }
  for (const phase of plan.phases) {
    const key = phaseKeys.get(phase.id)!
    for (const commit of phase.commitIds ?? []) link(key, byCommit.get(commit))
  }
  for (const worker of plan.workers) {
    for (const commit of worker.commitIds) link(worker.taskId, byCommit.get(commit))
  }
  for (const step of steps) {
    for (const pr of step.section?.prs ?? []) link(step.id, pr.repository)
  }
  // A merge worker can have no commits of its own. Resolve its destination
  // from the group's PR, its unambiguous siblings or the managed Git root.
  const roots = new Map<string, Set<string>>()
  for (const group of plan.groups ?? []) {
    if (!group.repository) continue
    const names = roots.get(group.repository) ?? new Set<string>()
    const pr = group.prId && byPr.get(group.prId)
    if (pr) names.add(pr)
    for (const phaseId of group.phaseIds) {
      for (const name of owners.get(phaseKeys.get(phaseId)!) ?? []) names.add(name)
    }
    roots.set(group.repository, names)
  }
  for (const group of plan.groups ?? []) {
    const ids = group.phaseIds.map(id => phaseKeys.get(id)!)
    const names = new Set(ids.flatMap(id => [...(owners.get(id) ?? [])]))
    const root = group.repository
    const aliases = root && roots.get(root)
    const repo = (group.prId && byPr.get(group.prId)) ||
      (aliases && aliases.size === 1 ? [...aliases][0] : undefined) ||
      (names.size === 1 ? [...names][0] : root)
    for (const id of ids) if (!owners.get(id)?.size) link(id, repo)
  }
  if (![...owners.values()].some(set => set.size)) return
  const columns = new Map<string, RepositoryColumn>()
  for (const step of steps) {
    const names = owners.get(step.id)!
    const repo = names.size === 1 ? [...names][0] : undefined
    const id = repo ? 'repository/' + repo : names.size ? 'other/shared' : 'other/unknown'
    const title = repo ?? (names.size ? '여러 저장소' : '저장소 미지정')
    const column = columns.get(id) ?? { id, title, members: [] }
    column.members.push(step)
    columns.set(id, column)
  }
  return [...columns.values()]
}

// Use one graph for planned work and live Tasks, keyed by stable phase IDs
// until the worker is linked. Only real dependency edges advance a stage.
export function executionRows(nodes: Work['nodes'], sections: PlanSection[], plan?: Plan | null,
  view: 'groups' | 'repositories' = 'groups'): Schedule {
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
  if (view === 'repositories' && plan) {
    const repositories = repositoryColumns(plan, ordered, phaseKeys)
    if (repositories) {
      for (const phase of plan.phases) {
        const step = steps.get(phaseKeys.get(phase.id)!)
        if (step) step.tabTitle ??= phase.tabTitle
      }
      for (const group of plan.groups ?? []) {
        const merge = group.mergePhaseId && steps.get(phaseKeys.get(group.mergePhaseId)!)
        if (merge) merge.merge = true
      }
      return { ...layoutRows(ordered, !!preview), repositories }
    }
  }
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

export function treeEdges(rows: Step[][], tail: string[] = [], repositories?: RepositoryColumn[]) {
  const steps = rows.flat()
  const edges: { from?: string; to: string }[] = []
  const starts = new Map<string, string>()
  for (const column of repositories ?? []) {
    const roots = column.members.filter(step => !step.deps.length)
    if (roots.length) edges.push({ to: column.id })
    for (const root of roots) starts.set(root.id, column.id)
  }
  for (const step of steps) {
    if (!step.deps.length) edges.push(starts.has(step.id) ? { from: starts.get(step.id), to: step.id } : { to: step.id })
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
