import { useEffect, useMemo, useState } from 'react'
import type { TerminalSession } from '../shared/types'
import { implementationReceipt, type Activity, type Work } from '../shared/work'
import type { Plan, PlanTarget } from '../shared/plan'

// A desktop update can reconnect to an older server that doesn't journal
// delivery. Keep its acknowledgement in this window for this revision only.
export function withDelivery(work: Work, receipt?: Activity) {
  const root = work.nodes.find(n => n.id === work.rootId)
  if (!receipt || !root?.ownPlan || root.implementation || root.id !== receipt.taskId ||
      root.ownPlan.id !== receipt.planId || root.ownPlan.revision !== receipt.planRevision) return work
  return { ...work, nodes: work.nodes.map(n => n === root ? { ...n, implementation: receipt } : n) }
}

// Read a family once even when its terminals share a workspace.
export function useWork(sessions: TerminalSession[], connected: boolean, report: (error: unknown) => void) {
  const [families, setFamilies] = useState(new Map<string, Work>())
  const ids = [...new Set(sessions.flatMap(s => s.taskId ? [s.taskId] : []))].sort().join(' ')
  useEffect(() => {
    if (!connected) return
    let disposed = false
    let busy = false
    let dirty = false
    let snapshot = new Map<string, Work>()
    async function refresh(taskId?: string) {
      if (busy) { dirty = true; return }
      busy = true
      do {
        dirty = false
        // An overlapping event or topology change always rebuilds all families.
        const family = taskId && snapshot.get(taskId)
        taskId = undefined
        const result = family ? new Map(snapshot) : new Map<string, Work>()
        for (const id of family ? [family.rootId] : ids.split(' ')) {
          if (!id || (!family && result.has(id))) continue
          if (disposed || dirty) break
          try {
            const work = await window.munni.work.show(id)
            for (const node of work.nodes) result.set(node.id, work)
          } catch (error) {
            if (!disposed && !dirty) report(error)
          }
        }
        if (!disposed && !dirty) {
          snapshot = result
          setFamilies(result)
        }
      } while (dirty && !disposed)
      busy = false
    }
    const off = window.munni.terminal.onChanged(event => {
      if (!event || event.event === 'task.changed') void refresh()
      else if (event.event === 'work.changed' || event.event === 'plan.changed') void refresh(event.taskId)
    })
    void refresh()
    return () => { disposed = true; off() }
  }, [ids, connected, report])
  const [sent, setSent] = useState<Map<string, Activity>>(() => new Map())
  function delivered(target: PlanTarget) {
    const work = families.get(target.taskId)
    if (!work) return
    const receipt = { ...implementationReceipt(target), seq: work.cursor, at: Date.now() }
    setSent(old => new Map(old).set(target.taskId, receipt))
  }
  const visible = useMemo(() => {
    if (!sent.size) return families
    const result = new Map(families)
    for (const [id, receipt] of sent) {
      const work = families.get(id)
      if (!work) continue
      const view = withDelivery(work, receipt)
      if (view !== work) for (const n of work.nodes) result.set(n.id, view)
    }
    return result
  }, [families, sent])
  return { families: visible, delivered }
}

export function usePlan(taskId?: string, connected = true, refreshOnFocus = false) {
  const [data, setData] = useState<{ id: string; plan?: Plan | null; error?: string }>()
  useEffect(() => {
    if (!taskId || !connected) return
    let generation = 0
    const refresh = () => {
      const current = ++generation
      window.munni.plans.show(taskId).then(plan => {
        if (current === generation) setData({ id: taskId, plan })
      }).catch(error => {
        if (current === generation) setData({ id: taskId, error: String(error) })
      })
    }
    const off = window.munni.terminal.onChanged(event => {
      if (!event || (event.event === 'plan.changed' && taskId === event.taskId)) refresh()
    })
    // Local Dev links do not change the reviewed revision or emit plan.changed.
    if (refreshOnFocus) window.addEventListener('focus', refresh)
    refresh()
    return () => {
      generation++
      off()
      if (refreshOnFocus) window.removeEventListener('focus', refresh)
    }
  }, [taskId, connected, refreshOnFocus])
  return data?.id === taskId ? data : undefined
}
