import { hasPhaseDetail, type Plan, type PlanContent, type PlanTarget, type TestPlan, type WorkerPlan } from './plan'
import type { TaskStatus, TaskView, TerminalSession } from './types'

export const noteKinds = ['outcome', 'discussion', 'decision', 'change', 'deviation', 'progress', 'question', 'approval'] as const
export type NoteKind = typeof noteKinds[number]
export type ActivityKind = NoteKind | 'turn' | 'resolution' | 'implementation' | 'plan' | 'task' | 'commit' | 'test'
export interface Evidence {
  original?: string
  log?: string
  screenshot?: string
  git?: { cwd: string; branch: string; head: string; status: string; diff: string }
}
export interface Note {
  planId?: string
  planRevision?: number
  conversationRef?: string
  workspaceId?: string
  taskId: string
  kind: NoteKind | 'resolution' | 'turn'
  usage?: string
  remaining?: string
  planning?: true
  question?: string
  action?: string
  summary: string
  reason?: string
  next?: string
  sessionId?: string
  resolves?: number
  evidence?: Evidence
}
export interface TestRun {
  planTaskId: string
  revision: number
  testId: string
  status: 'passed' | 'failed' | 'skipped'
  source: 'command' | 'reported'
  command?: string[]
  cwd: string
  exitCode?: number
}
export type TestReport = TestRun & {
  summary?: string
  sessionId?: string
  evidence?: Evidence
  since: number
}
export interface Activity extends Omit<Note, 'kind' | 'evidence'> {
  seq: number
  at: number
  kind: ActivityKind
  statusChanged?: true
  hasEvidence?: boolean
  git?: { branch: string; head: string }
  run?: TestRun
  planRevision?: number
  planId?: string
}
export function implementationReceipt({ taskId, sessionId, planId, revision }: PlanTarget) {
  return { taskId, sessionId, kind: 'implementation' as const, planId, planRevision: revision,
    summary: 'Rev. ' + revision + ' 구현 요청을 메인 에이전트에게 전달했어요.' }
}
export interface Check {
  id: string
  name: string
  taskId: string
  planTaskId: string
  level: 'unit' | 'integration'
  status: TestRun['status'] | 'not_run' | 'stale'
  last?: Activity
}
export interface WorkNode extends TaskView {
  worker?: WorkerPlan
  tabName?: string
  planTaskId: string
  goal?: string
  hasOwnPlan: boolean
  ownPlan?: Pick<Plan, 'id' | 'revision'>
  planRevision?: number
  planStatus?: Plan['status']
  planBoundary?: number
  mainRef?: string
  outcome?: Activity
  implementation?: Activity
  report?: { text: string; at: number }
  lastChangeAt?: number
  lastStatusAt?: number
  lastUpdate?: Activity
  lastDecision?: Activity
  waitingFor: string[]
  commits?: { completed: number; total: number; blocked: number }
  next?: string
  nextAt?: number
  nextWorkspaceId?: string
}
export interface Work {
  discussion?: import('./discussion').Discussion
  discussionError?: string
  rootId: string
  cursor: number
  nodes: WorkNode[]
  checks: Check[]
  open: Activity[]
  events: Activity[]
  conversations?: Activity[]
  truncated: boolean
}

// Assigned phases follow their Task, even when a plan edit resets phase progress.
export function unfinishedImplementation(plan: Plan, statusOf: (taskId: string) => TaskStatus | undefined) {
  for (const phase of plan.phases) {
    if ((phase.taskId ? statusOf(phase.taskId) : phase.status) !== 'completed') return phase.title
  }
  for (const worker of plan.workers) {
    if (statusOf(worker.taskId) !== 'completed') return worker.role
  }
  if (plan.phases.length || plan.workers.length) return
  const commits = plan.prs.flatMap(pr => pr.commits)
  if (commits.length) return commits.find(c => c.status !== 'completed')?.message
  if (statusOf(plan.taskId) !== 'completed') return plan.goal
}

export function implementationComplete(plan: Plan, statusOf: (taskId: string) => TaskStatus | undefined) {
  return unfinishedImplementation(plan, statusOf) === undefined
}

export function testLevel(test: TestPlan) {
  return test.level ?? (/^(integration|e2e|통합)(\b|\s|$)/i.test(test.type) ? 'integration' : 'unit')
}

export function testOwner(plan: PlanContent, test: TestPlan, owner: string) {
  if (testLevel(test) === 'integration') return owner
  return test.taskId ?? plan.workers.find(w => w.commitIds.includes(test.commitId ?? ''))?.taskId ?? owner
}

export function assignedPlan(plan: Plan, taskId: string): Plan {
  if (plan.taskId === taskId) return plan
  const ids = new Set(plan.workers.find(w => w.taskId === taskId)?.commitIds)
  const tests = plan.tests.filter(t => testOwner(plan, t, plan.taskId) === taskId)
  const prs = plan.prs.map(pr => ({ ...pr, commits: pr.commits.filter(c => ids.has(c.id)) }))
    .filter(pr => pr.commits.length || tests.some(t => t.prId === pr.id))
  const detailed = plan.phases?.some(hasPhaseDetail)
  const phases = detailed ? plan.phases.filter(p => p.taskId === taskId) : plan.phases
  return { ...plan, phases, prs, tests }
}

export function attention(work: Work) {
  const reasons = work.open.map(item => item.summary)
  for (const node of work.nodes) {
    if (node.status === 'blocked' || node.commits?.blocked) reasons.push('Blocked · ' + node.title)
    if (node.status === 'completed' && node.commits && node.commits.completed < node.commits.total) {
      reasons.push('Review incomplete commits · ' + node.title)
    }
  }
  for (const check of work.checks) {
    if (check.status === 'failed') reasons.push('Failed · ' + check.name)
    if (check.status === 'stale') reasons.push('Retest · ' + check.name)
    if (['not_run', 'skipped'].includes(check.status) &&
        work.nodes.some(n => n.id === check.taskId && n.status === 'completed')) reasons.push('Unverified · ' + check.name)
  }
  return reasons
}

export function nextAction(work: Work) {
  const first = attention(work)[0]
  if (first) return first
  const workers = work.nodes.filter(n => n.id !== work.rootId)
  const running = workers.find(n => n.status === 'in_progress')
  const ready = workers.filter(n => n.status === 'pending' && !n.waitingFor.length)
  const root = work.nodes.find(n => n.id === work.rootId)!
  if (ready.length) return 'Ready · ' + ready.map(n => n.title).join(' / ')
  if (running) return running.next ?? 'In progress · ' + running.title
  const check = work.checks.find(c => c.status !== 'passed')
  if (check) return 'Verify · ' + check.name
  return root.next ?? (root.status === 'completed' ? 'Task completed' : 'Review progress with the main agent')
}

export function sessionsFor(taskId: string, sessions: TerminalSession[]) {
  return sessions.filter(session => session.taskId === taskId).sort((a, b) =>
    Number(b.processStatus === 'running') - Number(a.processStatus === 'running'))
}
