import { useEffect, useState } from 'react'
import type { TerminalSession } from '../shared/types'
import type { Work } from '../shared/work'
import type { Plan } from '../shared/plan'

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
  return families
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
