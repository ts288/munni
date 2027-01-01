import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'
import { planByteLimit, type CommitPlan, type Plan, type PlanContent, type PlanGroup, type TestPlan } from '../shared/plan'
import { parseDevPlan } from '../shared/dev'
import { taskStatuses, type TaskStatus } from '../shared/types'
import type { ServerEvent } from '../shared/protocol'
import { planSections } from '../shared/plan-sections'
import { parseFlows } from '../shared/plan-flow'
import { testLevel, testOwner } from '../shared/work'
import { parseWorkers } from './worker-plan'
import { validatePhaseOrder } from '../shared/plan-order'
import { prepareAssignments } from './plan-assignment'
import { execution } from '../shared/worker-execution'
import { writeJson } from '../runtime/json-file'
import type { TaskStore } from './task-store'
import type { DiscussionStore } from './discussion-store'

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Expected ${label} object`)
  return value as Record<string, unknown>
}

function checkFields(item: Record<string, unknown>, label: string, allowed: string[]) {
  for (const field of Object.keys(item)) {
    if (!allowed.includes(field)) throw new Error(`Unsupported ${label} field: ${field}`)
  }
}

function text(value: unknown, field: string) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} must be non-empty text`)
  return value.trim()
}

function pipeline(value: unknown) {
  const pair = record(value, 'phase pipeline')
  checkFields(pair, 'pipeline', ['asIs', 'toBe'])
  function flowchart(key: 'asIs' | 'toBe') {
    const source = pair[key]
    if (typeof source !== 'string' || !source.trim()) throw new Error(`pipeline.${key} must be non-empty text`)
    // The indentation of the very first line positions its box over the next row.
    return source.replace(/\r\n?/g, '\n')
  }
  return { asIs: flowchart('asIs'), toBe: flowchart('toBe') }
}

function list(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`)
  return value
}

function strings(value: unknown, field: string) {
  return list(value, field).map(item => text(item, field))
}

function progress(value: unknown): TaskStatus {
  if (!taskStatuses.includes(value as TaskStatus)) throw new Error(`Status must be one of ${taskStatuses.join(', ')}`)
  return value as TaskStatus
}

// Keep the review graph consistent with the actual worker graph both before
// and after --assign replaces phase dependencies with Task IDs.
function validateGroups(plan: PlanContent) {
  const phases = new Map(plan.phases.map(p => [p.id, p]))
  const owners = new Map<string, PlanGroup>()
  const usedWorkers = new Set<string>()
  const usedPrs = new Set<string>()
  const destinations = new Map<string, string>()
  const branches = new Set<string>()
  for (const group of plan.groups ?? []) {
    if (!group.phaseIds.length) throw new Error('Empty group ' + group.id)
    if (group.mergePhaseId && (!group.phaseIds.includes(group.mergePhaseId) || group.phaseIds.length < 2)) {
      throw new Error('Invalid merge phase in ' + group.id)
    }
    const pr = plan.prs.find(p => p.id === group.prId)
    if (group.prId && (!pr || usedPrs.has(group.prId))) throw new Error('Invalid or shared group PR ' + group.prId)
    if (pr) usedPrs.add(pr.id)
    if (group.repository || group.worktree || group.branch || group.base) {
      if (!group.repository || !isAbsolute(group.repository) || !group.worktree || !isAbsolute(group.worktree) ||
          !group.branch || !group.base || group.branch === group.base) throw new Error('Expected repository, worktree, branch and base in ' + group.id)
      const repo = normalize(group.repository)
      const destination = normalize(group.worktree)
      const ref = JSON.stringify([repo, group.branch])
      if (repo === destination || (destinations.has(repo) && destinations.get(repo) !== destination) || branches.has(ref)) {
        throw new Error('Use one integration worktree per repository and distinct PR branches')
      }
      if ([...destinations].some(([other, path]) => other !== repo && path === destination)) {
        throw new Error('Different repositories must have separate integration worktrees')
      }
      destinations.set(repo, destination)
      branches.add(ref)
      if (group.phaseIds.length > 1 && !group.mergePhaseId) throw new Error('Parallel Git workers need a merge phase')
    }
    for (const id of group.phaseIds) {
      const phase = phases.get(id)
      if (!phase || owners.has(id)) throw new Error('Unknown or repeated group phase ' + id)
      if (phase.taskId) {
        if (usedWorkers.has(phase.taskId)) throw new Error('Group phases must use separate worker Tasks')
        usedWorkers.add(phase.taskId)
      } else phase.dependsOn ??= []
      if (pr && phase.commitIds?.some(c => !pr.commits.some(item => item.id === c))) {
        throw new Error('Phase commit outside group PR ' + id)
      }
      owners.set(id, group)
    }
  }

  const workers = new Map(plan.workers.map(w => [w.taskId, w]))
  const byTask = new Map(plan.phases.filter(p => p.taskId).map(p => [p.taskId!, p.id]))
  for (const group of plan.groups ?? []) {
    if (!group.prId) continue
    const pr = plan.prs.find(p => p.id === group.prId)!
    const commits = new Set(group.phaseIds.flatMap(id => {
      const phase = phases.get(id)!
      const assigned = phase.taskId ? workers.get(phase.taskId)?.commitIds : undefined
      return assigned ?? phase.commitIds ?? []
    }))
    if (pr.commits.length !== commits.size || pr.commits.some(c => !commits.has(c.id))) {
      throw new Error('Assign each group PR commit to a phase in ' + group.id)
    }
  }
  const edges = new Map<string, Set<string>>()
  const dependencies = new Map<string, string[]>()
  for (const { id, taskId, dependsOn } of plan.phases) {
    const group = owners.get(id)
    const deps = taskId ? (workers.get(taskId)?.dependsOn ?? []).flatMap(task => byTask.get(task) ?? []) : dependsOn ?? []
    dependencies.set(id, deps)
    if (group && id === group.mergePhaseId && group.phaseIds.some(other => other !== id && !deps.includes(other))) {
      throw new Error('Merge phase must depend on every implementation phase in ' + group.id)
    }
    const vertex = group?.id ?? id
    if (!edges.has(vertex)) edges.set(vertex, new Set())
    for (const dep of deps) {
      const parent = owners.get(dep)
      if (parent && parent === group) continue
      edges.get(vertex)!.add(parent?.id ?? dep)
    }
  }
  for (const [id, deps] of dependencies) {
    for (const dep of deps) {
      const parent = owners.get(dep)
      if (!parent || parent === owners.get(id)) continue
      const internalDeps = new Set(parent.phaseIds.flatMap(phase => dependencies.get(phase) ?? []))
      if (parent.phaseIds.some(other => !internalDeps.has(other) && !deps.includes(other))) {
        throw new Error('Depend on the merged result of ' + parent.id)
      }
    }
  }
  for (const group of plan.groups ?? []) {
    if (!group.repository) continue
    const upstream = plan.groups?.find(g => g.repository === group.repository && g.branch === group.base)
    if (upstream && !edges.get(group.id)?.has(upstream.id)) throw new Error('Missing base group dependency ' + upstream.id)
  }
  validatePhaseOrder([...edges].map(([id, deps]) => ({
    id, title: id, status: 'pending', dependsOn: [...deps],
  })))
}

// Array position defines implementation order. Tests own their references, so
// a round trip through plan show cannot leave stale reverse links on commits.
function content(input: Record<string, unknown>, previous?: Plan, savedRevision?: number): PlanContent {
  checkFields(input, 'plan', ['id', 'taskId', 'goal', 'approach', 'phases', 'prs', 'tests', 'workers', 'groups', 'dev', 'status', 'revision', 'updatedAt', 'confirmedAt', 'history'])
  const previousCommits = new Map(previous?.prs.flatMap(pr => pr.commits.map(c => [c.id, c] as const)))
  const suppliedTestIds = new Map<string, string[]>()
  const ids = new Set<string>()
  const prIds = new Set<string>()
  const commits = new Map<string, { prId: string; commit: CommitPlan }>()
  function unique(value: unknown, kind: string) {
    const id = text(value, kind + ' ID')
    if (id.length > 120 || /[\s\p{Cc}]/u.test(id)) throw new Error(`Invalid ${kind} ID: ${id}`)
    if (ids.has(id)) throw new Error(`Duplicate plan item ID: ${id}`)
    ids.add(id)
    return id
  }

  const goal = text(input.goal, 'goal')
  const approach = text(input.approach, 'approach')
  const oldPhases = new Map(previous?.phases.map(phase => [phase.id, phase]))
  const phases = list(input.phases === undefined ? previous?.phases ?? [] : input.phases, 'phases').map(value => {
    const phase = record(value, 'phase')
    checkFields(phase, 'phase', ['id', 'title', 'tabTitle', 'status', 'summary', 'pipeline', 'implementation', 'taskId', 'commitIds', 'testIds', 'execution', 'dependsOn', 'discussionIds'])
    const id = unique(phase.id, 'phase')
    const title = text(phase.title, 'phase title')
    const old = oldPhases.get(id)
    const status = phase.status === undefined ? old?.status ?? 'pending' : progress(phase.status)
    if (savedRevision === undefined && status !== (old?.status ?? 'pending')) {
      throw new Error('Use plan phase-status to change progress for ' + id)
    }
    let recommendation = old?.execution
    if (phase.execution !== undefined) {
      const suggested = record(phase.execution, 'phase execution')
      checkFields(suggested, 'phase execution', ['model', 'effort', 'reason'])
      recommendation = { ...execution(suggested), reason: text(suggested.reason, 'execution reason') }
    }
    const detail = {
      tabTitle: phase.tabTitle === undefined ? undefined : text(phase.tabTitle, 'phase tabTitle'),
      execution: recommendation,
      dependsOn: phase.dependsOn === undefined ? undefined : strings(phase.dependsOn, 'phase dependsOn'),
      discussionIds: phase.discussionIds === undefined ? old?.discussionIds : strings(phase.discussionIds, 'phase discussionIds'),
      summary: phase.summary === undefined ? undefined : text(phase.summary, 'phase summary'),
      pipeline: phase.pipeline === undefined ? undefined : pipeline(phase.pipeline),
      implementation: phase.implementation === undefined ? undefined : text(phase.implementation, 'phase implementation'),
      taskId: phase.taskId === undefined ? undefined : text(phase.taskId, 'phase taskId'),
      commitIds: phase.commitIds === undefined ? undefined : strings(phase.commitIds, 'phase commitIds'),
      testIds: phase.testIds === undefined ? undefined : strings(phase.testIds, 'phase testIds'),
    }
    // Never prevent reading an old plan on account of its diagram syntax.
    if (savedRevision === undefined && detail.pipeline &&
        (detail.pipeline.asIs !== old?.pipeline?.asIs || detail.pipeline.toBe !== old?.pipeline?.toBe)) {
      parseFlows(detail.pipeline)
    }
    // Summaries and diagrams illustrate the implementation. Editing them alone
    // creates a reviewable revision without discarding completed work or checks.
    const revised = old && (old.title !== title || previous?.goal !== goal || previous?.approach !== approach ||
      old.implementation !== detail.implementation || old.taskId !== detail.taskId ||
      JSON.stringify(old.commitIds) !== JSON.stringify(detail.commitIds) ||
      JSON.stringify(old.testIds) !== JSON.stringify(detail.testIds))
    return { id, title, ...detail, status: revised ? 'pending' as const : status }
  })
  validatePhaseOrder(phases)
  const prs = list(input.prs, 'prs').map(value => {
    const pr = record(value, 'PR')
    checkFields(pr, 'PR', ['id', 'repository', 'title', 'purpose', 'scope', 'commits'])
    const prId = unique(pr.id, 'PR')
    prIds.add(prId)
    return {
      id: prId, title: text(pr.title, 'PR title'), purpose: text(pr.purpose, 'PR purpose'), scope: text(pr.scope, 'PR scope'),
      ...(pr.repository === undefined ? {} : { repository: text(pr.repository, 'PR repository') }),
      commits: list(pr.commits, 'commits').map((value, index) => {
        const c = record(value, 'commit')
        checkFields(c, 'commit', ['id', 'message', 'purpose', 'changes', 'plannedFiles', 'order', 'status', 'testIds', 'lastProgressRevision'])
        const id = unique(c.id, 'commit')
        if (c.testIds !== undefined) suppliedTestIds.set(id, strings(c.testIds, 'testIds'))
        const existing = previousCommits.get(id)
        const status = c.status === undefined ? existing?.status ?? 'pending' : progress(c.status)
        if (savedRevision === undefined && (existing?.status ?? 'pending') !== status) {
          throw new Error(`Use plan commit-status to change progress for ${id}`)
        }
        const commit: CommitPlan = {
          id, message: text(c.message, 'commit message'), purpose: text(c.purpose, 'commit purpose'),
          changes: strings(c.changes, 'changes'), plannedFiles: strings(c.plannedFiles, 'plannedFiles'),
          order: index + 1, status, testIds: [],
        }
        // Only stored progress markers are authoritative, including during a show/update round trip.
        if (savedRevision !== undefined && c.lastProgressRevision !== undefined) {
          const last = c.lastProgressRevision
          if (typeof last !== 'number' || !Number.isSafeInteger(last) || last < 1 || last > savedRevision) {
            throw new Error(`Invalid progress revision for ${id}`)
          }
          commit.lastProgressRevision = last
        } else if (existing?.lastProgressRevision !== undefined) {
          commit.lastProgressRevision = existing.lastProgressRevision
        }
        commits.set(id, { prId, commit })
        return commit
      }),
    }
  })
  const workers = parseWorkers(input.workers, new Set(commits.keys()))
  const tests = list(input.tests, 'tests').map((value): TestPlan => {
    const t = record(value, 'test')
    checkFields(t, 'test', ['id', 'name', 'type', 'purpose', 'given', 'when', 'then', 'steps', 'prId', 'commitId', 'level', 'taskId', 'sinceRevision'])
    const id = unique(t.id, 'test')
    const prId = t.prId === undefined ? undefined : text(t.prId, 'prId')
    const commitId = t.commitId === undefined ? undefined : text(t.commitId, 'commitId')
    const taskId = t.taskId === undefined ? undefined : text(t.taskId, 'test taskId')
    const level = t.level
    if (level !== undefined && level !== 'unit' && level !== 'integration') throw new Error('Invalid test level')
    if (!prId && !commitId && !taskId && !level) throw new Error(`Test ${id} needs prId, commitId, taskId or level`)
    if (taskId && !workers.some(w => w.taskId === taskId)) throw new Error('Unknown test worker ' + taskId)
    const assigned = workers.find(w => w.commitIds.includes(commitId ?? ''))
    if (taskId && assigned && assigned.taskId !== taskId) throw new Error('Test and commit have different workers')
    const sinceRevision = savedRevision === undefined ? undefined : t.sinceRevision
    if (sinceRevision !== undefined && (typeof sinceRevision !== 'number' || !Number.isSafeInteger(sinceRevision) ||
        sinceRevision < 1 || sinceRevision > savedRevision!)) throw new Error('Invalid test revision')
    if (prId && !prIds.has(prId)) throw new Error(`Test ${id} references unknown PR ${prId}`)
    if (commitId) {
      const target = commits.get(commitId)
      if (!target) throw new Error(`Test ${id} references unknown commit ${commitId}`)
      if (prId && target.prId !== prId) throw new Error(`Test ${id}: ${commitId} does not belong to ${prId}`)
      target.commit.testIds.push(id)
    }
    const test: TestPlan = {
      level, taskId, sinceRevision,
      id, name: text(t.name, 'test name'), type: text(t.type, 'test type'), purpose: text(t.purpose, 'test purpose'),
      given: text(t.given, 'given'), when: text(t.when, 'when'), then: text(t.then, 'then'),
      steps: strings(t.steps === undefined ? [] : t.steps, 'steps'), prId, commitId,
    }
    if (taskId && testLevel(test) === 'integration') throw new Error('Integration tests belong to the goal')
    return test
  })
  for (const [id, supplied] of suppliedTestIds) {
    // Accept an unchanged derived field from a previous show, even if the
    // corresponding test was moved or removed in this edit.
    const links = JSON.stringify(supplied)
    if (links !== JSON.stringify(previousCommits.get(id)?.testIds) &&
        links !== JSON.stringify(commits.get(id)!.commit.testIds)) {
      throw new Error(`Inconsistent testIds for ${id}. Set commitId on the tests and omit testIds.`)
    }
  }
  const plan: PlanContent = { goal, approach, phases, prs, tests, workers }
  if (input.groups !== undefined) {
    plan.groups = list(input.groups, 'groups').map(raw => {
      const group = record(raw, 'group')
      const optional = ['summary', 'mergePhaseId', 'repository', 'worktree', 'branch', 'base', 'prId'] as const
      checkFields(group, 'group', ['id', 'title', 'phaseIds', ...optional])
      const value: PlanGroup = {
        id: unique(group.id, 'group'), title: text(group.title, 'group title'), phaseIds: strings(group.phaseIds, 'group phaseIds'),
      }
      for (const key of optional) if (group[key] !== undefined) value[key] = text(group[key], 'group ' + key)
      return value
    })
    validateGroups(plan)
  }
  if (input.dev !== undefined) {
    plan.dev = parseDevPlan(input.dev)
    for (const service of plan.dev.services) {
      if (!plan.groups?.some(g => g.worktree && normalize(g.worktree) === normalize(service.worktree))) {
        throw new Error('Dev 서비스에는 해당 저장소의 최종 통합 worktree를 지정하세요. ' + service.name)
      }
    }
  }
  const commitOwners = new Map(workers.flatMap(w => w.commitIds.map(id => [id, w.taskId] as const)))
  const scenarios = new Map(tests.map(t => [t.id, t]))
  const assigned = new Map<string, string>()
  for (const phase of phases) {
    if (phase.taskId && !workers.some(w => w.taskId === phase.taskId)) throw new Error('Unknown phase worker ' + phase.taskId)
    if (phase.taskId && phase.dependsOn) throw new Error('Use worker dependsOn for assigned phases')
    for (const id of phase.commitIds ?? []) {
      if (!commits.has(id)) throw new Error('Unknown phase commit ' + id)
      if (commitOwners.get(id) !== phase.taskId) throw new Error('Phase and commit have different workers')
      if (assigned.has(id)) throw new Error('Duplicate phase assignment for ' + id)
      assigned.set(id, phase.id)
    }
  }
  for (const phase of phases) {
    // A legacy draft can reference goal checks in the same phase as unit tests.
    // Retain the tests and their commit links, only move the ownership boundary.
    if (phase.taskId && phase.testIds) phase.testIds = phase.testIds.filter(id => {
      const check = scenarios.get(id)
      return !check || testLevel(check) !== 'integration'
    })
    for (const id of phase.testIds ?? []) {
      const test = scenarios.get(id)
      if (!test) throw new Error('Unknown phase test ' + id)
      if (testOwner(plan, test, '') !== (phase.taskId ?? '')) throw new Error('Phase and test have different workers')
      const commitPhase = test.commitId && assigned.get(test.commitId)
      if (commitPhase && commitPhase !== phase.id) throw new Error('Test and commit belong to different phases')
      if (assigned.has(id)) throw new Error('Duplicate phase assignment for ' + id)
      assigned.set(id, phase.id)
    }
  }
  return plan
}

function fields(plan: PlanContent) {
  const items = new Map<string, Record<string, unknown>>()
  items.set('Plan', { goal: plan.goal, approach: plan.approach })
  plan.groups?.forEach(({ id, title, summary, mergePhaseId, repository, worktree, branch, base, prId, phaseIds }, index) =>
    items.set('Group ' + id, { title, summary, mergePhaseId, repository, worktree, branch, base, prId, phaseIds, order: index + 1 }))
  if (plan.dev) items.set('Dev', { title: 'Dev 환경 배포 및 테스트', settings: JSON.stringify(plan.dev) })
  plan.phases.forEach(({ id, status, ...phase }, index) => items.set('Phase ' + id, { ...phase, order: index + 1 }))
  plan.prs.forEach(({ id, commits, ...pr }, index) => {
    items.set('PR ' + id, { ...pr, order: index + 1 })
    for (const { id: commitId, status, testIds, lastProgressRevision, ...commit } of commits) {
      items.set('Commit ' + commitId, { ...commit, prId: id })
    }
  })
  plan.workers.forEach(({ taskId, ...worker }, index) => items.set('Worker ' + taskId, { ...worker, order: index + 1 }))
  plan.tests.forEach(({ id, sinceRevision, ...test }, index) => items.set('Test ' + id, { ...test, order: index + 1 }))
  return items
}

// PR-wide checks apply to all of its commits. A test targeting a commit only
// affects that commit, even when it also identifies the containing PR.
function requirements(plan: PlanContent) {
  const result = new Map<string, string>()
  const tests = new Map<string, string[]>()
  for (const { name, prId, commitId, sinceRevision, ...expectation } of plan.tests) {
    const target = commitId ?? prId
    if (!target) continue
    const group = tests.get(target) ?? []
    group.push(JSON.stringify(expectation))
    tests.set(target, group)
  }
  for (const group of tests.values()) group.sort()
  const owners = new Map(plan.workers.flatMap(w => w.commitIds.map(id => [id, w.taskId] as const)))
  for (const pr of plan.prs) {
    result.set(pr.id, JSON.stringify([pr.repository, pr.purpose, pr.scope, tests.get(pr.id)]))
    for (const c of pr.commits) {
      result.set(c.id, JSON.stringify([pr.id, c.purpose, c.changes, c.plannedFiles, owners.get(c.id), tests.get(c.id)]))
    }
  }
  return result
}

// Use the same assignment as the Plan and Tests views, including the single-owner
// fallback when a phase does not explicitly list all its tests and commits.
function implementationByItem(plan: PlanContent, taskId: string) {
  const bodies = new Map(plan.phases.map(p => ['phase/' + p.id, p.implementation]))
  const items = new Map<string, string>()
  for (const section of planSections({ ...plan, taskId }, [], taskId)) {
    const body = bodies.get(section.id)
    if (!body) continue
    for (const pr of section.prs) for (const commit of pr.commits) items.set(commit.id, body)
    for (const test of section.tests) items.set(test.id, body)
  }
  return items
}

function resetChangedProgress(previous: Plan, next: PlanContent, revision: number) {
  const oldScope = implementationByItem(previous, previous.taskId)
  const newScope = implementationByItem(next, previous.taskId)
  const scopeEdited = (id: string) => oldScope.get(id) !== newScope.get(id)
  const oldBodies = new Map(previous.phases.filter(p => p.implementation).map(p => [p.id, p.implementation]))
  const newBodies = next.phases.filter(p => p.implementation)
  const groupScope = (plan: PlanContent) => JSON.stringify(plan.groups?.map(({ title, summary, ...target }) => target))
  const implementationEdited = groupScope(previous) !== groupScope(next) || oldBodies.size !== newBodies.length || newBodies.some(p => p.implementation !== oldBodies.get(p.id))
  const before = requirements(previous)
  const after = requirements(next)
  const changed = (id: string) => before.get(id) !== after.get(id)
  const goalChanged = previous.goal !== next.goal || previous.approach !== next.approach
  const previousWorkers = new Map(previous.workers.map(w => [w.taskId, w]))
  const affected = new Set<string>()
  for (const worker of next.workers) {
    if (JSON.stringify(worker) !== JSON.stringify(previousWorkers.get(worker.taskId))) affected.add(worker.taskId)
  }
  const owners = new Map(next.workers.flatMap(w => w.commitIds.map(id => [id, w.taskId] as const)))
  const changedCommits = new Set<string>()
  const changedPrs = new Set<string>()
  for (const pr of next.prs) {
    for (const c of pr.commits) {
      const owner = owners.get(c.id)
      if (goalChanged || changed(pr.id) || changed(c.id) || scopeEdited(c.id) || (owner && affected.has(owner))) {
        c.status = 'pending'
        changedCommits.add(c.id)
        changedPrs.add(pr.id)
      }
    }
  }
  // Removing a commit or worker changes the scope of integration checks too.
  for (const pr of previous.prs) {
    if (pr.commits.some(c => !after.has(c.id))) changedPrs.add(pr.id)
  }
  const oldTests = new Map(previous.tests.map(t => [t.id, t]))
  const criteria = ({ name, sinceRevision, ...rest }: TestPlan) => JSON.stringify(rest)
  for (const test of next.tests) {
    const old = oldTests.get(test.id)
    const owner = testOwner(next, test, previous.taskId)
    const integration = testLevel(test) === 'integration'
    const scopeChanged = integration
      ? implementationEdited || changedPrs.size > 0 || affected.size > 0 || next.workers.length !== previous.workers.length
      : test.commitId ? changedCommits.has(test.commitId)
        : test.prId ? changedPrs.has(test.prId)
          : next.workers.find(w => w.taskId === owner)?.commitIds.some(id => changedCommits.has(id))
    test.sinceRevision = !old || goalChanged || scopeEdited(test.id) || scopeChanged || affected.has(owner) || criteria(test) !== criteria(old)
      ? revision : old.sinceRevision ?? previous.history.at(-1)?.revision ?? previous.revision
  }
}

function changesSince(previous: Plan, next: PlanContent) {
  const before = fields(previous)
  const changes: string[] = []
  for (const [label, item] of fields(next)) {
    const old = before.get(label)
    before.delete(label)
    if (!old) {
      changes.push(`Added ${label} · ${item.title ?? item.message ?? item.name ?? item.role}`)
      continue
    }
    for (const field of new Set([...Object.keys(old), ...Object.keys(item)])) {
      const value = item[field]
      if (JSON.stringify(old[field]) === JSON.stringify(value)) continue
      if (field === 'pipeline') {
        const action = !old[field] ? 'Added' : !value ? 'Removed' : 'Updated'
        changes.push(`${label} · ${action} AS-IS / TO-BE flowcharts`)
        continue
      }
      const display = (v: unknown) => Array.isArray(v) ? v.join(' · ') || '—' : String(v ?? '—')
      changes.push(`${label} · ${field}: ${display(old[field])} → ${display(value)}`)
    }
  }
  for (const [label, item] of before) changes.push(`Removed ${label} · ${item.title ?? item.message ?? item.name ?? item.role}`)
  return changes
}

function timestamp(value: unknown) {
  return typeof value === 'number' && Number.isFinite(new Date(value).getTime())
}

function checkRevision(actual: number, expected: unknown) {
  if (expected !== actual) throw new Error(`Expected current revision ${actual}. Run munni plan show <task-id> --json and reapply changes.`)
}

export class PlanStore {
  constructor(private readonly directory: string, private readonly tasks: TaskStore,
    private readonly emit: (event: ServerEvent) => void, private readonly discussions?: Pick<DiscussionStore, 'show'>) {}

  private file(taskId: string) {
    return join(this.directory, encodeURIComponent(taskId) + '.json')
  }

  show(taskId: string): Plan | null {
    this.tasks.get(taskId)
    let saved: Plan
    try {
      saved = JSON.parse(readFileSync(this.file(taskId), 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw new Error(`Cannot read plan for ${taskId}: ${(error as Error).message}`)
    }
    if (saved?.taskId !== taskId || typeof saved.id !== 'string' || !saved.id ||
        !Number.isSafeInteger(saved.revision) || saved.revision < 1 || !timestamp(saved.updatedAt) ||
        !['draft', 'confirmed'].includes(saved.status) ||
        (saved.status === 'draft' ? saved.confirmedAt !== null : !timestamp(saved.confirmedAt)) ||
        !Array.isArray(saved.history) || saved.history.some((entry, index) => !entry || !timestamp(entry.at) ||
          !Number.isSafeInteger(entry.revision) || entry.revision < 1 || entry.revision > saved.revision ||
          (index > 0 && entry.revision <= saved.history[index - 1].revision) ||
          (entry.reason !== null && typeof entry.reason !== 'string') ||
          !Array.isArray(entry.changes) || entry.changes.some(change => typeof change !== 'string'))) {
      throw new Error(`Invalid saved plan for ${taskId}`)
    }
    return { ...saved, ...content(record(saved, 'plan'), undefined, saved.revision) }
  }

  private save(plan: Plan) {
    if (Buffer.byteLength(JSON.stringify(plan)) > planByteLimit) {
      // Keep existing history intact. A large replacement would otherwise store
      // both the full old and new bodies again, even when shrinking the plan.
      const latest = plan.history.at(-1)
      if (latest?.revision === plan.revision) {
        latest.changes = latest.changes.map(change => change.length > 4096 ? change.slice(0, 256).replace(/[\uD800-\uDBFF]$/, '') + '…' : change)
      }
      if (Buffer.byteLength(JSON.stringify(plan)) > planByteLimit) throw new Error('Plan with history exceeds 3 MiB')
    }
    writeJson(this.file(plan.taskId), plan)
    this.emit({ event: 'plan.changed', taskId: plan.taskId, revision: plan.revision })
    return plan
  }

  update(taskId: string, input: unknown, reason?: string) {
    const previous = this.show(taskId)
    const data = record(input, 'plan')
    if (data.taskId !== undefined && data.taskId !== taskId) throw new Error('Plan belongs to a different Task')
    if (data.id !== undefined && data.id !== previous?.id) throw new Error('Plan ID does not match the saved plan')
    if (data.status !== undefined && data.status !== 'draft' && data.status !== 'confirmed') {
      throw new Error('Plan status must be draft or confirmed')
    }
    if (previous || data.revision !== undefined) checkRevision(previous?.revision ?? 0, data.revision)
    const why = reason === undefined ? null : text(reason, 'reason')
    const next = content(data, previous ?? undefined)
    if (next.phases.some(p => p.discussionIds?.length)) {
      const discussion = this.discussions?.show(taskId)
      const ids = new Set(discussion?.nodes.slice(1).map(n => n.id))
      for (const phase of next.phases) {
        const links = phase.discussionIds ?? []
        if (new Set(links).size !== links.length || links.some(id => !ids.has(id)))
          throw new Error('Expected distinct request or branch IDs from this Task discussion for phase ' + phase.id)
      }
    }
    for (const worker of next.workers) {
      if (this.tasks.get(worker.taskId).parentTaskId !== taskId) throw new Error('Worker must be a child Task: ' + worker.taskId)
    }
    const changes = previous ? changesSince(previous, next) : ['Created draft']
    if (previous && !changes.length) return previous
    const now = Date.now()
    const revision = (previous?.revision ?? 0) + 1
    if (previous) resetChangedProgress(previous, next, revision)
    else for (const test of next.tests) test.sinceRevision = revision
    return this.save({
      ...next, id: previous?.id ?? randomUUID(), taskId, revision, status: 'draft', updatedAt: now, confirmedAt: null,
      history: [...(previous?.history ?? []), { revision, at: now, changes, reason: why }],
    })
  }

  private current(taskId: string) {
    const plan = this.show(taskId)
    if (!plan) throw new Error('This Task has no plan. Create a draft with munni plan update first.')
    return plan
  }

  confirm(taskId: string, revision: number, assign = false, dependencies?: Record<string, string[]>) {
    const plan = this.current(taskId)
    checkRevision(plan.revision, revision)
    const owners = new Map(plan.tests.map(test => [test.id, testOwner(plan, test, taskId)]))
    const children = assign ? prepareAssignments(plan, dependencies) : []
    if (plan.status === 'confirmed' && !children.length) return plan
    const now = Date.now()
    const confirmed: Plan = { ...plan, revision: plan.revision + 1, status: 'confirmed', updatedAt: now, confirmedAt: now }
    if (!children.length) return this.save(confirmed)
    // Recheck every link before making Tasks visible. Only the server derives
    // assignments from the reviewed snapshot. No edited plan can enter here.
    Object.assign(confirmed, content(record(confirmed, 'plan'), undefined, confirmed.revision))
    for (const test of confirmed.tests) {
      if (owners.get(test.id) !== testOwner(confirmed, test, taskId)) test.sinceRevision = confirmed.revision
    }
    return this.tasks.withChildren(taskId, children, () => this.save(confirmed))
  }

  setPhaseStatus(taskId: string, id: string, status: TaskStatus, revision: number) {
    const plan = this.current(taskId)
    checkRevision(plan.revision, revision)
    const phase = plan.phases.find(p => p.id === id)
    if (!phase) throw new Error('Unknown phase ID: ' + id)
    if (phase.status === progress(status)) return plan
    phase.status = status
    return this.save({ ...plan, revision: plan.revision + 1, updatedAt: Date.now() })
  }

  setProgress(taskId: string, id: string, status: TaskStatus, revision: number) {
    const plan = this.current(taskId)
    const commit = plan.prs.flatMap(pr => pr.commits).find(c => c.id === id)
    if (!commit) throw new Error(`Unknown commit plan ID: ${id}`)
    // Another commit's progress does not invalidate a worker's snapshot.
    const minimum = Math.max(plan.history.at(-1)?.revision ?? plan.revision, commit.lastProgressRevision ?? 0)
    if (!Number.isSafeInteger(revision) || revision < minimum || revision > plan.revision) {
      throw new Error(`Invalid or stale revision for ${id}. Review the current plan before reporting progress.`)
    }
    if (commit.status === progress(status)) return plan
    commit.status = status
    commit.lastProgressRevision = plan.revision + 1
    return this.save({ ...plan, revision: plan.revision + 1, updatedAt: Date.now() })
  }

  remove(taskId: string) {
    rmSync(this.file(taskId), { force: true })
  }
}
