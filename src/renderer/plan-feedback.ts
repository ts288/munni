import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { Plan, PlanComment, PlanReview } from '../shared/plan'
import { testQuote } from '../shared/plan-comments'
import { planSections } from '../shared/plan-sections'
import { testLevel, type Work } from '../shared/work'
import { isPlannedAgent } from '../shared/plan-order'
import { removedMarks, reviewMarks, type ReviewMark, type SentReview } from './plan-changes'
import { loadPreference, savePreference } from './workspace'

export interface ReviewState {
  draft?: PlanComment
  editing?: number
  comments: PlanComment[]
  sent: SentReview[]
  sources?: Record<string, string>
}

// Plan, Tests and Tree can all be mounted in the same window. The browser
// only raises a storage event in other windows, so notify these readers here.
const listeners = new Set<() => void>()
const sending = new Set<string>()
const unsaved = new Set<string>()
const cache = new Map<string, ReviewState>()
let version = 0
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
function notify() {
  version++
  listeners.forEach(fn => fn())
}
const snapshot = () => version

function read(id: string): ReviewState {
  return cache.get(id) ?? loadPreference('planReview.' + id, { comments: [], sent: [] })
}

export function updateReview(id: string, changes: Partial<ReviewState>) {
  const next = { ...read(id), ...changes }
  if (next.sources && ('comments' in changes || 'draft' in changes)) {
    const active = new Set([...next.comments.map(c => c.section), next.draft?.section])
    next.sources = Object.fromEntries(Object.entries(next.sources).filter(([key]) => active.has(key)))
  }
  cache.set(id, next)
  const key = 'planReview.' + id
  // Prioritize unsent notes if retained source snapshots fill browser storage.
  if (savePreference(key, next) || (next.sent.some(s => s.sources) &&
      savePreference(key, { ...next, sent: next.sent.map(({ sources, ...batch }) => batch) }))) {
    unsaved.delete(id)
  } else {
    unsaved.add(id)
  }
  notify()
}

export function useFeedback(id: string) {
  const stamp = useSyncExternalStore(subscribe, snapshot, snapshot)
  return { review: useMemo(() => read(id), [id, stamp]), sending: sending.has(id), unsaved: unsaved.has(id) }
}

export async function deliverFeedback(batch: PlanReview[], revise = false) {
  if (!batch.length || batch.some(r => sending.has(r.planId) || read(r.planId).draft)) {
    throw new Error('작성 중인 의견이나 전달 중인 요청을 먼저 확인해 주세요.')
  }
  for (const r of batch) sending.add(r.planId)
  notify()
  try {
    if (revise) await window.munni.plans.revise(batch)
    else await window.munni.plans.review(batch[0])
    for (const { planId, revision, comments } of batch) {
      const { sent, sources } = read(planId)
      updateReview(planId, { comments: [], sent: [{ revision, comments, sources }, ...sent] })
    }
  } finally {
    for (const r of batch) sending.delete(r.planId)
    notify()
  }
}

type Unread = { planId: string; batchFromEnd: number; index: number }

// Batches are prepended. A newly delivered request must not inherit an
// acknowledgement from the snapshot the user actually clicked.
export function reviewKey(planId: string, sent: SentReview[], mark: ReviewMark): Unread {
  return { planId, batchFromEnd: sent.length - sent.indexOf(mark.batch), index: mark.index }
}

export function acknowledgeChanges(changes: Unread[]) {
  for (const planId of new Set(changes.map(item => item.planId))) {
    const sent = [...read(planId).sent]
    let updated = false
    for (const item of changes) {
      if (item.planId !== planId) continue
      const pos = sent.length - item.batchFromEnd
      const batch = sent[pos]
      if (batch && !batch.seen?.includes(item.index)) {
        sent[pos] = { ...batch, seen: [...(batch.seen ?? []), item.index] }
        updated = true
      }
    }
    if (updated) updateReview(planId, { sent })
  }
}

export function treeFeedback(work: Work, plan?: Plan | null, nested = new Map<string, Plan>()) {
  const counts = new Map<string, number>()
  const waiting = new Map<string, number>()
  const unread = new Map<string, Unread[]>()
  const batch: Omit<PlanReview, 'sessionId'>[] = []
  let count = 0, draft = false, busy = false, stale = false
  for (const node of work.nodes) {
    const root = node.id === work.rootId
    const ref = root ? plan : node.ownPlan
    if (!ref?.id) continue
    const state = read(ref.id)
    draft ||= !!state.draft
    busy ||= sending.has(ref.id)
    if (!state.comments.length && !state.sent.length) continue
    if (state.comments.length) batch.push({ planId: ref.id, revision: ref.revision, taskId: node.id, comments: state.comments })
    const owners = new Map<string, string>()
    const source = root ? plan : nested.get(ref.id)
    const current = source?.revision === ref.revision ? source : undefined
    const reviewed = new Set(state.sent.flatMap(s => s.comments.map(c => c.section)))
    const marks: ReviewMark[] = []
    if (current) {
      for (const section of planSections(current, work.nodes, current.taskId)) {
        const id = root && isPlannedAgent(section, current.taskId) ? section.id : section.taskId
        const phase = current.phases.find(p => 'phase/' + p.id === section.id)
        owners.set(section.id, id)
        if (reviewed.has(section.id)) marks.push(...reviewMarks(current, state.sent, section.id, section.body))
        for (const test of section.tests) {
          // Earlier plans also attached integration scenarios directly to a
          // phase. Keep their feedback with the phase visible in Plan.
          const linked = phase?.testIds?.includes(test.id) || (test.commitId && phase?.commitIds?.includes(test.commitId))
          const integration = testLevel(test) === 'integration' && (id === node.id || !linked)
          const key = 'test/' + test.id
          owners.set(key, integration ? 'integration:' + node.id : id)
          if (reviewed.has(key)) {
            const changed = state.sent.some(s => s.revision < current.revision && s.comments.some(c => c.section === key))
            marks.push(...reviewMarks(current, state.sent, key, changed ? testQuote(test) : ''))
          }
        }
      }
      marks.push(...removedMarks(current, state.sent))
    } else {
      for (const check of work.checks) if (check.planTaskId === node.id) {
        owners.set('test/' + check.id, check.level === 'integration' ? 'integration:' + node.id : check.taskId)
      }
      for (const batch of state.sent) batch.comments.forEach((comment, index) => marks.push({ batch, comment, index }))
    }
    for (const mark of marks) {
      if (mark.batch.seen?.includes(mark.index)) continue
      const id = owners.get(mark.comment.section) ?? node.id
      if (mark.changed) {
        const items = unread.get(id) ?? []
        items.push(reviewKey(ref.id, state.sent, mark))
        unread.set(id, items)
      } else {
        waiting.set(id, (waiting.get(id) ?? 0) + 1)
      }
    }
    for (const c of state.comments) {
      const id = owners.get(c.section) ?? node.id
      counts.set(id, (counts.get(id) ?? 0) + 1)
      stale ||= c.revision !== ref.revision
      count++
    }
  }
  function acknowledge(id: string) {
    const changes = unread.get(id)
    if (changes) acknowledgeChanges(changes)
  }
  return { counts, waiting, unread, acknowledge, batch, count, busy, draft, stale }
}

export function useTreeFeedback(work: Work, plan?: Plan | null) {
  const stamp = useSyncExternalStore(subscribe, snapshot, snapshot)
  const [nested, setNested] = useState(new Map<string, Plan>())
  useEffect(() => {
    let active = true
    const requests = work.nodes.flatMap(({ id, ownPlan: ref }) => {
      if (id === work.rootId || !ref || nested.get(ref.id)?.revision === ref.revision) return []
      if (!read(ref.id).sent.some(batch => batch.revision < ref.revision)) return []
      return [window.munni.plans.show(id).then(plan =>
        plan?.id === ref.id && plan.revision === ref.revision ? plan : null).catch(() => null)]
    })
    if (requests.length) void Promise.all(requests).then(plans => {
      if (!active || !plans.some(Boolean)) return
      const next = new Map(nested)
      for (const plan of plans) if (plan) next.set(plan.id, plan)
      setNested(next)
    })
    return () => { active = false }
  }, [work, nested, stamp])
  return useMemo(() => treeFeedback(work, plan, nested), [work, plan, nested, stamp])
}
