import { existsSync, realpathSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeJson } from '../runtime/json-file'
import { assignedWorktree } from '../runtime/group-git'
import type { Plan, PlanTarget } from '../shared/plan'
import type { TaskView } from '../shared/types'
import type { PlanStore } from './plan-store'
import type { TaskStore } from './task-store'
import type { ServerEvent } from '../shared/protocol'
import { agentTabName } from '../shared/layout'
import { implementationComplete, implementationReceipt, noteKinds, testLevel, testOwner, type Activity, type Check, type Evidence,
  type Note, type TestReport, type TestRun, type Work, type WorkNode } from '../shared/work'

function text(value: unknown, label: string, limit = 1500) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new Error('Invalid ' + label)
  return value.trim()
}

function optional(value: unknown, label: string) {
  return value === undefined ? undefined : text(value, label)
}

function validateEvidence(input: Evidence) {
  if (!input || typeof input !== 'object' || !Object.keys(input).length ||
      Object.keys(input).some(k => !['git', 'original', 'log', 'screenshot'].includes(k)) ||
      Buffer.byteLength(JSON.stringify(input)) > 3 * 1024 * 1024) throw new Error('Invalid evidence or evidence exceeds 3 MiB')
  for (const key of ['log', 'original'] as const) {
    if (input[key] !== undefined && typeof input[key] !== 'string') throw new Error('Invalid ' + key)
  }
  if (input.screenshot !== undefined && (typeof input.screenshot !== 'string' ||
      !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(input.screenshot))) throw new Error('Expected a PNG or JPEG')
  if (input.git !== undefined) {
    for (const key of ['cwd', 'head', 'branch', 'status', 'diff'] as const) {
      if (typeof input.git?.[key] !== 'string') throw new Error('Invalid Git evidence')
    }
  }
}

function read<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function matchesDirectory(plan: Plan, task: TaskView, level: Check['level'], cwd: string) {
  if (level === 'integration' && plan.groups?.some(g => g.worktree)) {
    return plan.groups.some(g => {
      if (!g.worktree) return false
      try { return realpathSync(g.worktree) === cwd } catch { return false }
    })
  }
  // Cleanup intentionally restores inheritance after removing a merged worker.
  // Its evidence still describes the assigned checkout, never the parent.
  if (level === 'unit' && !task.workingDirectory && plan.groups) {
    const phase = plan.phases.find(p => p.taskId === task.id)
    const group = phase && plan.groups.find(g => g.repository && g.phaseIds.includes(phase.id))
    if (phase && group) {
      try { return assignedWorktree(plan, group, phase.id) === cwd } catch { return false }
    }
  }
  return task.effectiveWorkingDirectory === cwd
}

// Only the terminal server writes this journal. One sequence orders changes
// across sibling Tasks. Evidence is read on demand and never broadcast.
export class WorkStore {
  private entries: Activity[] = []
  private readonly file: string
  private readonly directory: string
  private cursor = 0
  private error?: Error

  constructor(directory: string, private tasks: TaskStore, private plans: PlanStore,
    private emit: (event: ServerEvent) => void) {
    this.directory = directory
    this.file = join(directory, 'activity.json')
    if (!existsSync(this.file)) return
    try {
      const data = read<{ cursor: number; entries: Activity[] }>(this.file)
      let prev = 0
      if (!Number.isSafeInteger(data.cursor) || data.cursor < 0 || !Array.isArray(data.entries)) throw new Error('Invalid journal')
      for (const entry of data.entries) {
        if (!Number.isSafeInteger(entry.seq) || entry.seq <= prev || entry.seq > data.cursor ||
            typeof entry.taskId !== 'string' || typeof entry.summary !== 'string') throw new Error('Invalid journal entry')
        prev = entry.seq
      }
      this.entries = data.entries
      this.cursor = data.cursor
    } catch (error) {
      this.error = new Error('Cannot load work history: ' + (error as Error).message)
    }
  }

  private artifact(seq: number) {
    return join(this.directory, 'evidence', String(seq) + '.json')
  }

  private append(data: Omit<Activity, 'seq' | 'at'>, evidence?: Evidence) {
    if (this.error) throw this.error
    const seq = this.cursor + 1
    const entry: Activity = { ...data, at: Date.now(), seq, hasEvidence: !!evidence }
    if (evidence) {
      validateEvidence(evidence)
      if (evidence.git) entry.git = { branch: evidence.git.branch.slice(0, 255), head: evidence.git.head.slice(0, 64) }
      writeJson(this.artifact(seq), evidence)
    }
    const entries = [...this.entries, entry]
    try { writeJson(this.file, { cursor: seq, entries }) }
    catch (error) {
      if (evidence) rmSync(this.artifact(seq), { force: true })
      throw error
    }
    this.cursor = seq
    this.entries = entries
    this.emit({ event: 'work.changed', taskId: entry.taskId })
    return entry
  }

  // The source mutation is already durable. Never suggest retrying it if the journal fails.
  track(taskId: string, kind: 'plan' | 'task' | 'commit', summary: string, planRevision?: number, conversationRef?: string,
    statusChanged = false) {
    try { this.append({ taskId, kind, summary: summary.slice(0, 1500), planRevision, conversationRef,
      statusChanged: statusChanged || undefined }) }
    catch (error) { console.error('Could not log ' + kind, error) }
  }

  // Direct implementation requests use --assign. Never claim a desktop message was delivered.
  assigned(target: PlanTarget, conversationRef: string) {
    this.append({ ...implementationReceipt(target), conversationRef,
      summary: 'Rev. ' + target.revision + ' 메인 대화에서 구현을 요청했어요.' })
  }

  // A receipt acknowledges delivery only. Confirmation and progress come
  // from the agent, and a failed journal write must never repeat the input.
  delivered(target: PlanTarget, conversationRef?: string) {
    try { this.append({ ...implementationReceipt(target), conversationRef }) }
    catch (error) { console.error('Could not log implementation delivery', error) }
  }

  remove(taskId: string) {
    if (this.error) throw this.error
    const removed = this.entries.filter(e => e.taskId === taskId || e.run?.planTaskId === taskId)
    const entries = this.entries.filter(e => e.taskId !== taskId && e.run?.planTaskId !== taskId)
    writeJson(this.file, { cursor: this.cursor, entries })
    this.entries = entries
    for (const e of removed) if (e.hasEvidence) rmSync(this.artifact(e.seq), { force: true })
  }

  evidence(taskId: string, seq: number) {
    this.tasks.get(taskId)
    if (!Number.isSafeInteger(seq) || !this.entries.some(e => e.taskId === taskId && e.seq === seq && e.hasEvidence)) {
      throw new Error('Evidence not found for this Task')
    }
    const data = read<Evidence>(this.artifact(seq))
    validateEvidence(data)
    return data
  }

  add(note: Note, author?: { conversationRef: string; workspaceId: string; main?: boolean }) {
    const { taskId, kind, resolves } = note
    this.tasks.get(taskId)
    const provenance = author && { conversationRef: author.conversationRef, workspaceId: author.workspaceId }
    if (kind === 'outcome') {
      const plan = this.plans.show(taskId)
      const content = plan?.history.at(-1)?.revision
      if (!author?.main || !note.sessionId || this.tasks.get(taskId).parentTaskId ||
          !plan || plan.status !== 'confirmed' || note.planId !== plan.id || !content || note.planRevision !== content ||
          !implementationComplete(plan, id => this.tasks.get(id).status) || note.next || note.action || resolves !== undefined) {
        throw new Error('Expected the verified Main and a completed, confirmed plan at the reviewed content revision')
      }
      if (this.show(taskId).nodes.find(node => node.id === taskId)?.outcome) {
        throw new Error('Implementation outcome already recorded for this version')
      }
      return this.append({ ...provenance, taskId, kind, planId: plan.id, planRevision: content,
        usage: optional(note.usage, 'hands-on verification'), remaining: optional(note.remaining, 'remaining work'),
        sessionId: note.sessionId, summary: text(note.summary, 'outcome'), reason: optional(note.reason, 'reason') }, note.evidence)
    }
    if (kind === 'turn') {
      if (resolves !== undefined) throw new Error('Resolve an open request separately')
      return this.append({
        ...provenance, planning: author && note.planning === true ? true : undefined, taskId, kind, question: text(note.question, 'question', 300).replace(/\s+/g, ' '),
        summary: text(note.summary, 'answer'), action: optional(note.action, 'user action'),
        sessionId: optional(note.sessionId, 'session ID'),
      })
    }
    if (kind === 'resolution') {
      const target = this.entries.find(e => e.seq === resolves && e.taskId === taskId)
      if (!target || !['approval', 'question'].includes(target.kind) || this.entries.some(e => e.resolves === resolves)) {
        throw new Error('Expected an open question or approval on this Task')
      }
    } else if (!noteKinds.includes(kind) || resolves !== undefined) throw new Error('Invalid context kind')
    return this.append({
      ...provenance, taskId, kind, resolves, summary: text(note.summary, 'summary'),
      reason: optional(note.reason, 'reason'), next: optional(note.next, 'next'),
      sessionId: optional(note.sessionId, 'session ID'),
    }, note.evidence)
  }

  // A resolution may come from a different terminal, or no terminal at all.
  resolvedRequest(seq: number) {
    const target = this.entries.find(e => e.seq === seq)
    if (!target?.sessionId) return
    const resolved = new Set(this.entries.map(e => e.resolves))
    const stillOpen = this.entries.some(e => e.sessionId === target.sessionId && e.taskId === target.taskId &&
      (!target.conversationRef || !e.conversationRef || e.conversationRef === target.conversationRef) &&
      (e.kind === 'question' || e.kind === 'approval') && !resolved.has(e.seq))
    if (!stillOpen) return target
  }

  record(report: TestReport) {
    const { planTaskId, revision, testId, status, source, command, exitCode, since } = report
    const plan = this.plans.show(planTaskId)
    if (!plan || !Number.isSafeInteger(revision) || revision > plan.revision ||
        revision < (plan.history.at(-1)?.revision ?? plan.revision)) throw new Error('Review the current plan revision before testing')
    const work = this.show(planTaskId)
    const check = work.checks.find(c => c.planTaskId === planTaskId && c.id === testId)
    if (!check) throw new Error('Unknown test ' + testId)
    const scenario = plan.tests.find(test => test.id === testId)!
    if (revision < (scenario.sinceRevision ?? 0)) throw new Error('Review the current plan revision before testing')
    if (!Number.isSafeInteger(since) || since < 0 || since > work.cursor || (check.last?.seq ?? 0) > since ||
        this.entries.some(e => e.seq > since && e.kind === 'change' && (check.level === 'integration'
          ? work.nodes.some(n => n.id === e.taskId) : e.taskId === check.taskId))) {
      throw new Error('Implementation or test result changed during this run. Review and retest.')
    }
    if (source === 'command') {
      if (!Array.isArray(command) || !command.length || command.some(arg => typeof arg !== 'string') ||
          JSON.stringify(command).length > 4096 || !Number.isInteger(exitCode) ||
          status !== (exitCode === 0 ? 'passed' : 'failed')) throw new Error('Invalid test command or exit status')
    } else if (source !== 'reported' || !['passed', 'failed', 'skipped'].includes(status) ||
        exitCode !== undefined || command !== undefined) throw new Error('Invalid test report')
    const integrated = check.level === 'integration' && plan.status === 'confirmed' &&
      plan.groups?.some(group => group.worktree && existsSync(group.worktree) && realpathSync(group.worktree) === report.cwd)
    if (source === 'command' && !integrated && work.nodes.find(node => node.id === check.taskId)?.effectiveWorkingDirectory !== report.cwd) {
      throw new Error('Test directory changed during execution. Review the assigned worktree.')
    }
    const run: TestRun = { planTaskId, revision, testId, status, source, command, exitCode, cwd: text(report.cwd, 'directory', 4096) }
    return this.append({
      taskId: check.taskId, kind: 'test', run, sessionId: optional(report.sessionId, 'session ID'),
      summary: (check.name + ' · ' + status).slice(0, 1500), reason: optional(report.summary, 'summary'),
    }, report.evidence)
  }

  show(id: string, since = 0, before = Number.MAX_SAFE_INTEGER,
    scope?: {workspaceId:string; conversationRef:string}): Work {
    if (!Number.isSafeInteger(before) || before <= since) throw new Error('Expected before to be greater than since')
    if (this.error) throw this.error
    if (!Number.isSafeInteger(since) || since < 0) throw new Error('Expected a nonnegative cursor')
    let root = this.tasks.get(id)
    while (root.parentTaskId) root = this.tasks.get(root.parentTaskId)
    const all = this.tasks.list(root.projectId)
    const family = [this.tasks.show(root.id)]
    const children = Map.groupBy(all, task => task.parentTaskId)
    for (const task of family) family.push(...(children.get(task.id) ?? []))
    const byId = new Map(family.map(t => [t.id, t]))
    const plans = new Map(family.map(t => [t.id, this.plans.show(t.id)]))
    const history = this.entries.filter(e => byId.has(e.taskId))
    const resolved = new Set<number>()
    const nextByTask = new Map<string, Activity>()
    const statusChanges = new Map<string, Activity>()
    const updates = new Map<string, Activity>()
    const decisions = new Map<string, Activity>()
    const requested = new Map<string, Activity>()
    const changed = new Map<string, Activity>()
    const results = new Map<string, Activity>()
    const contentRevision = plans.get(root.id)?.history.at(-1)?.revision
    let mainRef: string | undefined
    let outcome: Activity | undefined
    let lastChange = 0
    for (const entry of history) {
      if (entry.resolves !== undefined) resolved.add(entry.resolves)
      if (entry.taskId === root.id && entry.kind === 'plan' && entry.planRevision === contentRevision) {
        mainRef = entry.conversationRef
      }
      if (entry.kind === 'outcome' && entry.taskId === root.id) outcome = entry
      if (entry.next) nextByTask.set(entry.taskId, entry)
      if (entry.kind === 'task' && entry.statusChanged) statusChanges.set(entry.taskId, entry)
      if (entry.kind === 'implementation') requested.set(entry.taskId, entry)
      if (entry.kind === 'progress' || entry.kind === 'change' || entry.kind === 'deviation') updates.set(entry.taskId, entry)
      if (entry.kind === 'decision') decisions.set(entry.taskId, entry)
      if (entry.kind === 'change') {
        lastChange = entry.seq
        changed.set(entry.taskId, entry)
      }
      if (entry.run) results.set(entry.run.planTaskId + '/' + entry.run.testId, entry)
    }
    const open = history.filter(e => ['question', 'approval'].includes(e.kind) && !resolved.has(e.seq))
    const nodes: WorkNode[] = family.map(task => {
      const own = plans.get(task.id)
      const parent = task.parentTaskId ? plans.get(task.parentTaskId) : undefined
      const worker = parent?.workers.find(w => w.taskId === task.id)
      const plan = worker ? parent : own
      const commits = plan?.prs.flatMap(pr => pr.commits).filter(c => !worker || worker.commitIds.includes(c.id)) ?? []
      const next = nextByTask.get(task.id)
      const receipt = requested.get(task.id)
      const edit = own?.history.at(-1)
      // Assigning workers and recording progress also advance revision.
      // Only a content edit starts a new review cycle.
      const implementation = receipt && own && receipt.planId === own.id &&
        (receipt.planRevision ?? 0) >= (edit?.revision ?? 1) ? receipt : undefined
      return {
        lastUpdate: updates.get(task.id), lastChangeAt: changed.get(task.id)?.at, lastDecision: decisions.get(task.id),
        lastStatusAt: statusChanges.get(task.id)?.at,
        mainRef: task.id === root.id ? mainRef : undefined,
        outcome: task.id === root.id && outcome && own?.status === 'confirmed' && outcome.planId === own.id &&
          outcome.planRevision === edit?.revision && outcome.seq > lastChange &&
          implementationComplete(own, id => byId.get(id)?.status) ? outcome : undefined,
        implementation, planBoundary: own?.confirmedAt ?? edit?.at,
        ...task, worker, next: next?.next, nextAt: next?.at, nextWorkspaceId: next?.workspaceId,
        tabName: worker ? agentTabName(task, parent) : undefined,
        hasOwnPlan: !!own, planTaskId: plan?.taskId ?? task.id, goal: plan?.goal,
        ownPlan: own ? { id: own.id, revision: own.revision } : undefined,
        planRevision: plan?.revision, planStatus: plan?.status,
        commits: commits.length ? { total: commits.length,
          completed: commits.filter(c => c.status === 'completed').length,
          blocked: commits.filter(c => c.status === 'blocked').length } : undefined,
        waitingFor: worker?.dependsOn.filter(dep => byId.get(dep)?.status !== 'completed') ?? [],
      }
    })
    const checks: Check[] = []
    for (const plan of plans.values()) {
      if (!plan) continue
      for (const test of plan.tests) {
        const taskId = testOwner(plan, test, plan.taskId)
        const level = testLevel(test)
        const last = results.get(plan.taskId + '/' + test.id)
        const change = level === 'integration' ? lastChange : changed.get(taskId)?.seq ?? 0
        const stale = last && (last.taskId !== taskId || change > last.seq ||
          last.run!.revision < (test.sinceRevision ?? plan.history.at(-1)?.revision ?? plan.revision) ||
          (last.run!.source === 'command' && !matchesDirectory(plan, byId.get(taskId)!, level, last.run!.cwd)))
        checks.push({
          id: test.id, name: test.name, planTaskId: plan.taskId, taskId, level, last,
          status: stale ? 'stale' : last?.run?.status ?? 'not_run',
        })
      }
    }
    // Keep the evidence window independent from another worker's activity volume.
    const events = history.filter(e => e.seq > since && e.seq < before && (!scope || (
      e.taskId === id && !!scope.conversationRef && e.conversationRef === scope.conversationRef &&
      e.workspaceId === scope.workspaceId)))
    return { rootId: root.id, cursor: history.at(-1)?.seq ?? 0, nodes, checks, open,
      // Keep direct conversations visible even after a burst of test or commit events.
      conversations: events.length > 150 ? events.filter(e => e.kind === 'turn' || e.kind === 'discussion').slice(-150) : undefined,
      events: events.slice(-150), truncated: events.length > 150 }
  }
}
