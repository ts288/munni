import type { Plan } from './plan'
import { implementationComplete, type Work } from './work'

export type Stage = 'planning' | 'review' | 'confirmed' | 'implementing' | 'done' | 'discussion'
export type Resume = { focus: string; summary: string; remaining: string | null; sourceIds: string[] }
export type Fact = { id: string; question?: string; answer: string }

export function workStage(work?: Work, plan?: Plan | null): Stage {
  if (!work) return 'discussion'
  if (!plan) {
    const root = work.nodes.find((n) => n.id === work.rootId)
    const last = (work.conversations ?? work.events).findLast((e) => e.taskId === work.rootId && e.kind === 'turn')
    return !root?.planRevision && (work.discussion || last?.planning) ? 'planning' : 'discussion'
  }
  const owner = work.nodes.find((n) => n.id === plan.taskId)
  if (!owner) return 'discussion'
  if (plan.status === 'confirmed') {
    const full = { ...plan, phases: plan.phases ?? [], workers: plan.workers ?? [], prs: plan.prs ?? [] }
    const nodes = new Map(work.nodes.map(n => [n.id, n]))
    const completed = implementationComplete(full, id => nodes.get(id)?.status)
    const tracked = !!work.discussion && owner.id === work.rootId
    const edit = plan.history?.at(-1)
    // Reusing a Task preserves its status. Only a current execution, including
    // direct CLI progress, can move a discussion beyond confirmation.
    const current = (at?: number) => at != null && plan.confirmedAt != null && at >= plan.confirmedAt
    const members = [owner, ...full.workers.flatMap(w => nodes.get(w.taskId) ?? [])]
    const statusProgress = members.filter(n =>
      n.status && n.status !== 'pending' && (tracked
        ? current(n.lastStatusAt ?? n.completedAt)
        : n !== owner || n.status !== 'completed'))
    // The first revision after a content edit is confirmation itself. Unedited
    // phases and commits may still carry progress from the previous version.
    const steps = !tracked || !edit || plan.revision > edit.revision + 1
      ? [...full.phases, ...full.prs.flatMap(pr => pr.commits)] : []
    const progress = [...statusProgress, ...steps].map(step => step.status)
    if (completed && (!tracked || owner.outcome || progress.includes('completed'))) return 'done'
    const activity = members.some(n => current(n.lastChangeAt) || current(n.report?.at))
    return owner.implementation || activity || progress.some(s => s && s !== 'pending') ? 'implementing' : 'confirmed'
  }
  if (owner.implementation) return 'implementing'
  const last = (work.conversations ?? work.events).findLast((e) => e.taskId === owner.id && e.kind === 'turn')
  if (
    work.open.some((e) => e.taskId === owner.id && e.kind === 'approval') ||
    (last?.action && last.at >= (owner.planBoundary ?? 0))
  )
    return 'review'
  return plan.status === 'draft' && plan.history?.length ? 'planning' : 'discussion'
}

export function validText(value: unknown, size = 800): value is string {
  return (
    typeof value === 'string' &&
    !!value.trim() &&
    value.length <= size &&
    !/[\x00-\x08\x0b-\x1f\x7f-\x9f]|(?:sk-|ghp_|github_pat_|AKIA|xox[baprs]-)[\w-]{8,}|-----BEGIN |(?:password|token|api[_-]?key|secret|비밀번호)\s*[:=]|Bearer\s+\S+/i.test(
      value
    )
  )
}

// Require extractive evidence. Even a plausible claim copied from a draft must
// independently occur in a cited record, never just in the inherited fork.
export function validateResume(value: any, facts: Fact[]): Resume | undefined {
  if (
    !value ||
    !validText(value.focus, 120) ||
    !validText(value.summary, 600) ||
    (value.remaining !== null && !validText(value.remaining, 200)) ||
    !Array.isArray(value.sourceIds) ||
    !value.sourceIds.length ||
    value.sourceIds.length > facts.length
  )
    return
  const cited = value.sourceIds.map((id: unknown) => facts.find((f) => f.id === id))
  if (cited.includes(undefined)) return
  const sources = cited.flatMap((f: Fact) => [f.question ?? '', f.answer])
  for (const text of [value.focus, value.summary, value.remaining]) {
    if (text && !sources.some((s: string) => s.includes(text))) return
  }
  return { focus: value.focus, summary: value.summary, remaining: value.remaining, sourceIds: [...value.sourceIds] }
}
