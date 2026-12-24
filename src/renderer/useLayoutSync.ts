import { useEffect, useRef, useState, type RefObject } from 'react'
import type { LayoutSnapshot } from '../shared/types'

// Ignore a late snapshot when the user has selected another workspace in the meantime.
export function useLayoutSync(connected: boolean, selectionVersion: RefObject<number>,
  apply: (snapshot: LayoutSnapshot) => void, focus: (tabId: string, paneId?: string) => void, report: (error: unknown) => void) {
  const [snapshotFailed, setSnapshotFailed] = useState(false)
  const warned = useRef(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!connected) { setSnapshotFailed(false); return }
    let disposed = false
    let waiting = false
    let dirty = false
    async function refresh() {
      if (waiting) {
        dirty = true
        return
      }
      waiting = true
      do {
        dirty = false
        const version = selectionVersion.current
        try {
          const snapshot = await window.munni.layout.snapshot(true)
          if (version !== selectionVersion.current) dirty = true
          if (!disposed && !dirty) {
            setSnapshotFailed(false)
            if (snapshot.incompleteRestore && !warned.current) {
              warned.current = true
              report('일부 터미널을 복구하지 못했어요. 원본 배치 복구 방법은 README의 Workspace recovery를 확인하세요.')
            }
            apply(snapshot)
          }
        } catch (error) {
          if (!disposed) {
            setSnapshotFailed(true)
            report(error instanceof Error && error.message.includes('Unknown terminal server method')
              ? 'This server does not support terminal layouts. Save active work before upgrading the running server.'
              : error)
          }
        }
      } while (dirty && !disposed)
      waiting = false
    }
    const unsubscribe = window.munni.terminal.onChanged(event => {
      if (event?.event === 'layout.focus') {
        focus(event.tabId, event.paneId)
      } else if (event?.event !== 'plan.changed' && event?.event !== 'work.changed') void refresh()
    })
    void refresh()
    return () => { disposed = true; unsubscribe() }
  }, [connected, focus, apply, report, retry, selectionVersion])

  function refresh() {
    setSnapshotFailed(false)
    setRetry(value => value + 1)
  }
  return { snapshotFailed, refresh }
}
