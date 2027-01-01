import type { TaskStatus } from './types'
import type { Recommendation } from './worker-execution'
import type { DevBuild, DevPlan } from './dev'

export interface CommitPlan {
  id: string
  message: string
  purpose: string
  changes: string[]
  plannedFiles: string[]
  order: number
  status: TaskStatus
  lastProgressRevision?: number
  testIds: string[]
}

export interface PrPlan {
  id: string
  repository?: string
  title: string
  purpose: string
  scope: string
  commits: CommitPlan[]
}

export interface WorkerPlan {
  taskId: string
  role: string
  stage?: string
  branch?: string
  worktree?: string
  dependsOn: string[]
  commitIds: string[]
  files: string[]
}

export interface TestPlan {
  level?: 'unit' | 'integration'
  taskId?: string
  sinceRevision?: number
  id: string
  name: string
  type: string
  purpose: string
  given: string
  when: string
  then: string
  steps: string[]
  prId?: string
  commitId?: string
}

export interface Phase {
  id: string
  title: string
  /** Short description without the task number, for the terminal tab only. */
  tabTitle?: string
  /** Prerequisite phase IDs before assignment. Bound workers use sibling Task IDs. */
  dependsOn?: string[]
  /** Ordered request or branch IDs from this plan's root discussion, independent of worker assignment. */
  discussionIds?: string[]
  execution?: Recommendation
  summary?: string
  pipeline?: { asIs: string; toBe: string }
  implementation?: string
  taskId?: string
  commitIds?: string[]
  testIds?: string[]
  status: TaskStatus
}

export function hasPhaseDetail(phase: Phase) {
  return !!(phase.summary || phase.pipeline || phase.implementation || phase.taskId || phase.commitIds || phase.testIds || phase.execution || phase.dependsOn || phase.discussionIds?.length)
}

export interface PlanComment {
  section: string
  title: string
  quote: string
  // UTF-16 offsets in the original section, independent of panel width.
  range?: { start: number; end: number }
  body: string
  revision: number
}

export interface TestRemoval {
  taskId: string
  planId: string
  revision: number
  testId: string
}

export interface PlanTarget {
  taskId: string
  planId: string
  revision: number
  sessionId: string
}

export interface PlanReview extends PlanTarget {
  comments: PlanComment[]
}

// A review unit keeps stable phase IDs when workers receive their Task IDs.
export interface PlanGroup {
  id: string
  title: string
  summary?: string
  phaseIds: string[]
  mergePhaseId?: string
  repository?: string
  worktree?: string
  branch?: string
  base?: string
  prId?: string
}

export interface PlanContent {
  groups?: PlanGroup[]
  dev?: DevPlan
  phases: Phase[]
  goal: string
  approach: string
  prs: PrPlan[]
  tests: TestPlan[]
  workers: WorkerPlan[]
}

export interface PlanChange {
  at: number
  revision: number
  changes: string[]
  reason: string | null
}

export interface Plan extends PlanContent {
  devBuild?: DevBuild
  id: string
  taskId: string
  status: 'draft' | 'confirmed'
  revision: number
  updatedAt: number
  confirmedAt: number | null
  history: PlanChange[]
}

export const planByteLimit = 3 * 1024 * 1024

// History contains superseded text and deleted checks. Send only the current
// document. JSON escaping keeps terminal control sequences out of the paste.
export function reviewedText({ history, ...current }: Plan) {
  return JSON.stringify(current).replace(/[\u007f-\u009f]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
}

export const planPageSize = 6000
