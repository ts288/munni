import { useCallback, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { IconButton } from './icons'
import { loadPreference, savePreference } from './workspace'

type Zoom = number | 'auto' | 'fit'
interface Size { width: number; height: number; viewWidth: number; viewHeight: number }

const minZoom = 10
const maxZoom = 200

// Measure in layout pixels. The transformed graph never changes the size of its nodes.
export function treeZoom(zoom: Zoom, size: Size) {
  if (typeof zoom === 'number') return Math.max(minZoom, Math.min(maxZoom, Math.round(zoom)))
  const width = Math.floor(100 * size.viewWidth / size.width)
  const height = Math.floor(100 * size.viewHeight / size.height)
  // Start at a readable scale even on a narrow split. Explicit fit can go smaller.
  return zoom === 'fit' ? Math.max(1, Math.min(width, height, 100)) : Math.max(65, Math.min(width, 100))
}

// Native scroll range is extent minus viewport. Leave one scaled tree in
// each direction, even when the entire graph fits inside the viewport.
export function treeFrame(size: Size, scale: number) {
  const x = size.width * scale, y = size.height * scale
  return {
    width: size.viewWidth + 2 * x, height: size.viewHeight + 2 * y,
    left: x + (size.viewWidth - x) / 2, top: y + Math.max(0, (size.viewHeight - y) / 2),
    homeX: x, homeY: y,
  }
}

export function TreeCanvas({ preference, counts, actions, overview, children }: {
  preference: string; counts: ReactNode; actions?: ReactNode; overview: ReactNode; children: ReactNode
}) {
  const view = useRef<HTMLDivElement>(null)
  const graph = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<Size>()
  const [zoom, setZoom] = useState<Zoom>(() => loadPreference<Zoom>(preference, 'auto'))
  const percent = size ? treeZoom(zoom, size) : 100
  const scale = percent / 100
  const frame = useMemo(() => size && treeFrame(size, scale), [size, scale])
  const pan = useRef({ x: 0, y: 0 })
  const restored = useRef({ left: 0, top: 0 })
  const pinned = useRef<{ button: HTMLElement; left: number; top: number } | null>(null)
  const anchor = useRef<{ x: number; y: number; left: number; top: number } | null>(null)
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number; moving: boolean } | null>(null)

  const measure = useCallback(() => {
    const pane = view.current!, tree = graph.current!
    const width = tree.offsetWidth, height = tree.offsetHeight
    const viewWidth = pane.clientWidth, viewHeight = pane.clientHeight
    if (!width || !height || !viewWidth || !viewHeight) return
    setSize({ width, height, viewWidth, viewHeight })
  }, [])
  useLayoutEffect(() => {
    const key = preference + '.pan'
    pan.current = loadPreference(key, { x: 0, y: 0 })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(view.current!)
    observer.observe(graph.current!)
    return () => {
      observer.disconnect()
      savePreference(key, pan.current)
    }
  }, [measure, preference])

  // Remember displacement in graph coordinates across panel and node resizes.
  const rememberPan = useCallback((pane: HTMLDivElement) => {
    if (frame) pan.current = { x: (pane.scrollLeft - frame.homeX) / scale, y: (pane.scrollTop - frame.homeY) / scale }
  }, [frame, scale])
  useLayoutEffect(() => {
    if (!frame) return
    const pane = view.current!
    const point = anchor.current
    if (point) {
      pane.scrollLeft = frame.left + point.x * scale - point.left
      pane.scrollTop = frame.top + point.y * scale - point.top
      anchor.current = null
      rememberPan(pane)
    } else {
      pane.scrollLeft = frame.homeX + pan.current.x * scale
      pane.scrollTop = frame.homeY + pan.current.y * scale
    }
    // A still-loading plan can clamp the scroll range until its rows arrive.
    // Keep the original displacement through these programmatic scrolls.
    restored.current = { left: pane.scrollLeft, top: pane.scrollTop }
  }, [frame, zoom, scale, rememberPan])

  // Re-read the clicked header after its siblings move, even if the
  // overall graph dimensions didn't change enough to fire ResizeObserver.
  useLayoutEffect(() => {
    const point = pinned.current
    if (!point) return
    pinned.current = null
    const box = point.button.getBoundingClientRect()
    const content = graph.current!.getBoundingClientRect()
    const pane = view.current!.getBoundingClientRect()
    anchor.current = { x: (box.left - content.left) / scale, y: (box.top - content.top) / scale,
      left: point.left - pane.left, top: point.top - pane.top }
    measure()
  }, [children, measure, scale])

  function changeZoom(next: number | 'fit', event?: WheelEvent) {
    if (!size || !frame) return
    const pane = view.current!, tree = graph.current!
    if (typeof next === 'number') {
      next = treeZoom(next, size)
      if (next === percent && zoom === next) return
      const rect = pane.getBoundingClientRect(), content = tree.getBoundingClientRect()
      const left = event ? event.clientX - rect.left : pane.clientWidth / 2
      const top = event ? event.clientY - rect.top : pane.clientHeight / 2
      anchor.current = { x: (rect.left + left - content.left) / scale,
        y: (rect.top + top - content.top) / scale, left, top }
    } else {
      anchor.current = null
      pan.current = { x: 0, y: 0 }
      // Fit also recenters a graph that has been dragged in fit mode.
      if (zoom === 'fit') {
        pane.scrollLeft = frame.homeX
        pane.scrollTop = frame.homeY
      }
    }
    setZoom(next)
    savePreference(preference, next)
  }

  const wheel = useEffectEvent((event: WheelEvent) => {
    if ((!event.ctrlKey && !event.metaKey) || !event.deltaY) return
    event.preventDefault()
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : 1)
    changeZoom(percent - Math.sign(delta) * Math.min(15, Math.max(1, Math.abs(delta) / 3)), event)
  })
  useLayoutEffect(() => {
    const pane = view.current!
    pane.addEventListener('wheel', wheel, { passive: false })
    return () => pane.removeEventListener('wheel', wheel)
  }, [])

  return <div className="tree-scroll" aria-label="Task tree" onClickCapture={event => {
    const button = (event.target as Element).closest<HTMLElement>('.tree-group-toggle, .repository-toggle, .tree-group-actions button')
    if (!button || !frame) return
    if (zoom !== 'fit' && button.matches('.tree-group-toggle, .repository-toggle')) {
      const { left, top } = button.getBoundingClientRect()
      pinned.current = { button, left, top }
    }
    if (zoom === 'auto') {
      setZoom(percent)
      savePreference(preference, percent)
    }
  }}>
    <div className="tree-toolbar">
      <div className="tree-count">{counts}</div>
      <div className="tree-zoom" role="group" aria-label="Tree zoom">
        <IconButton icon="minus" label="Zoom out" disabled={percent <= minZoom} onClick={() => changeZoom(percent - 10)} />
        <button type="button" title="Reset zoom to 100%" onClick={() => changeZoom(100)}>{percent}%</button>
        <IconButton icon="add" label="Zoom in" disabled={percent >= maxZoom} onClick={() => changeZoom(percent + 10)} />
        <IconButton icon="fit" label="Fit tree to view" aria-pressed={zoom === 'fit'} onClick={() => changeZoom('fit')} />
      </div>
    </div>
    {actions}
    <div className="tree-overview">{overview}</div>
    <div className="tree-viewport" ref={view} tabIndex={0} aria-label="Task graph"
      onScroll={event => {
        const pane = event.currentTarget
        if (pane.scrollLeft !== restored.current.left || pane.scrollTop !== restored.current.top) rememberPan(pane)
        restored.current = { left: pane.scrollLeft, top: pane.scrollTop }
      }}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return
        const target = event.target as Element
        if (target.closest('[popover], .worker-execution, .inspect-node, .node-reconnect')) return
        const pane = event.currentTarget
        // Let a click reach the node. Only transfer capture once a drag starts.
        const handle = target.closest('button') ?? pane
        handle.setPointerCapture(event.pointerId)
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY,
          left: pane.scrollLeft, top: pane.scrollTop, moving: false }
      }}
      onPointerMove={event => {
        const start = drag.current
        if (!start || start.id !== event.pointerId) return
        const pane = event.currentTarget
        const dx = event.clientX - start.x, dy = event.clientY - start.y
        if (!start.moving) {
          if (Math.hypot(dx, dy) < 4) return
          pane.setPointerCapture(start.id)
          start.moving = true
        }
        pane.scrollLeft = start.left - dx
        pane.scrollTop = start.top - dy
      }}
      onPointerUp={() => { drag.current = null }}
      onPointerCancel={() => { drag.current = null }}
      onLostPointerCapture={event => {
        if (event.target === event.currentTarget) drag.current = null
      }}
    >
      <div className="tree-extent" style={frame ? {
        width: frame.width, height: frame.height,
      } : undefined}>
        <div className="tree-graph" ref={graph} style={{
          left: frame?.left, top: frame?.top, transform: 'scale(' + scale + ')',
        }}>{children}</div>
      </div>
    </div>
  </div>
}
