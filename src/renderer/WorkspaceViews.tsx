import { useLayoutEffect, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './icons'

const views = [
  { id: 'terminal', name: 'Terminal', title: 'Terminal view', icon: 'terminal' },
  { id: 'tree', name: 'Tree', title: 'Task tree', icon: 'tree' },
  { id: 'panel', name: 'Panel', title: 'Panel view', icon: 'detail' },
] as const

export type WorkspaceView = typeof views[number]['id']

export function WorkspaceViewSwitch({ view, select }: {
  view: WorkspaceView
  select: (value: WorkspaceView) => void
}) {
  return <nav className="view-switch" aria-label="Workspace view">
    {views.map(({ id, name, title, icon }) =>
      <button type="button" key={id} aria-pressed={view === id} title={title}
        onClick={() => select(id)}><Icon name={icon} />{name}</button>)}
  </nav>
}

// Keep one mounted subtree per surface. Moving its portal host preserves the
// terminal attachment, split panes, scroll position and any open Plan editor.
export function Surface({ slot, children }: { slot: RefObject<HTMLDivElement | null>; children: ReactNode }) {
  const [host] = useState(() => {
    const element = document.createElement('div')
    element.className = 'workspace-surface'
    return element
  })
  useLayoutEffect(() => {
    const target = slot.current!
    if (host.isConnected && 'moveBefore' in target && typeof target.moveBefore === 'function') target.moveBefore(host, null)
    else target.appendChild(host)
  }, [slot, host])
  useLayoutEffect(() => () => host.remove(), [host])
  return createPortal(children, host)
}
