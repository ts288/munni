import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import type { TerminalPage, TerminalTab } from '../shared/types'
import { loadPreference, orderedPages, pageId, savePreference } from './workspace'

// Cross the middle of a neighbour to move past it. Use the original boxes
// throughout the gesture so sliding a tab cannot change its own threshold.
export function dropIndex(centers: number[], from: number, x: number) {
  let to = from
  while (to > 0 && x <= centers[to - 1]) to--
  while (to < centers.length - 1 && x >= centers[to + 1]) to++
  return to
}

export function shortcutPage(pages: TerminalPage[], event: KeyboardEvent) {
  if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.defaultPrevented ||
      event.isComposing || event.keyCode === 229 || event.repeat || !/^[1-9]$/.test(event.key)) return
  return pages[Number(event.key) - 1]
}

export function TerminalTabStrip({ workspace, select, children }: {
  workspace: TerminalTab
  select: (page: TerminalPage) => void
  children: (page: TerminalPage, select: () => void, shortcut?: number) => ReactNode
}) {
  const preference = 'pageOrder.' + workspace.id
  const [order, setOrder] = useState(() => loadPreference<string[]>(preference, []))
  const pages = orderedPages(workspace, order)
  const ids = pages.map(pageId)
  const cancel = useRef<() => void>(undefined)
  const dragged = useRef(false)
  const strip = useRef<HTMLDivElement>(null)
  // Use the rendered order even if saving the drag order to local storage failed.
  const switchTab = useEffectEvent((event: KeyboardEvent) => {
    const page = shortcutPage(pages, event)
    if (!page || cancel.current || document.querySelector('dialog[open], :popover-open, .session-rename')) return
    event.preventDefault()
    event.stopPropagation()
    select(page)
  })
  useEffect(() => {
    window.addEventListener('keydown', switchTab, true)
    return () => window.removeEventListener('keydown', switchTab, true)
  }, [])

  const sequence = ids.join(',')
  useLayoutEffect(() => () => cancel.current?.(), [sequence])
  useLayoutEffect(() => {
    strip.current?.querySelector('.selected')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [sequence])

  function start(event: ReactPointerEvent<HTMLDivElement>) {
    dragged.current = false
    if (event.button !== 0 || !event.isPrimary || event.ctrlKey || pages.length < 2) return
    const button = (event.target as Element).closest<HTMLButtonElement>('.terminal-tab-select:enabled')
    if (!button) return
    event.preventDefault() // Keep keyboard focus in the current terminal.
    const bar: HTMLDivElement = event.currentTarget
    const items = Array.from(bar.children) as HTMLElement[]
    const source = button.parentElement!
    const from = items.indexOf(source)
    const { pointerId, clientX: startX } = event
    const boxes = items.map(item => ({ left: item.offsetLeft, width: item.offsetWidth }))
    const centers = boxes.map(box => box.left + box.width / 2)
    const gap = boxes[1].left - boxes[0].left - boxes[0].width
    const step = boxes[from].width + gap
    const maxLeft = boxes.at(-1)!.left + boxes.at(-1)!.width - boxes[from].width
    const initialScroll = bar.scrollLeft
    let x = startX, to = from, frame = 0
    const controller = new AbortController()
    const options = { signal: controller.signal }

    function preview() {
      const { left, right } = bar.getBoundingClientRect()
      const edge = Math.min(24, bar.clientWidth / 4)
      const scroll = x < left + edge ? -8 : x > right - edge ? 8 : 0
      const before = bar.scrollLeft
      if (scroll) bar.scrollLeft += scroll
      const offset = x - startX + bar.scrollLeft - initialScroll
      const position = Math.max(0, Math.min(maxLeft, boxes[from].left + offset))
      source.style.translate = position - boxes[from].left + 'px'
      const next = dropIndex(centers, from, x - left + bar.scrollLeft)
      if (next !== to) {
        to = next
        items.forEach((item, i) => {
          if (i === from) return
          const shift = i >= to && i < from ? step : i > from && i <= to ? -step : 0
          item.style.translate = shift + 'px'
        })
      }
      frame = bar.scrollLeft !== before ? requestAnimationFrame(preview) : 0
    }

    function reset() {
      controller.abort()
      cancelAnimationFrame(frame)
      bar.classList.remove('reordering')
      source.classList.remove('dragging')
      for (const item of items) item.style.removeProperty('translate')
      cancel.current = undefined
    }
    cancel.current = reset
    button.setPointerCapture(pointerId)
    bar.addEventListener('pointermove', e => {
      if (e.pointerId !== pointerId) return
      x = e.clientX
      if (!dragged.current) {
        if (Math.abs(x - startX) < 4) return
        dragged.current = true
        bar.classList.add('reordering')
        source.classList.add('dragging')
      }
      cancelAnimationFrame(frame)
      preview()
    }, options)
    bar.addEventListener('pointerup', e => {
      if (e.pointerId !== pointerId) return
      reset()
      if (!dragged.current) return
      to = dropIndex(centers, from, e.clientX - bar.getBoundingClientRect().left + bar.scrollLeft)
      if (from === to) return
      const next = [...ids]
      next.splice(to, 0, ...next.splice(from, 1))
      setOrder(next)
      savePreference(preference, next)
    }, options)
    bar.addEventListener('lostpointercapture', e => {
      if (e.pointerId === pointerId) reset()
    }, options)
    window.addEventListener('blur', reset, options)
    window.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      reset()
    }, { ...options, capture: true })
  }

  return <div ref={strip} className="tab-strip" aria-label="Terminals in selected workspace"
    onPointerDown={start}
    onClickCapture={event => {
      // Chromium may dispatch a click after pointerup on a reordered button.
      if (dragged.current && event.detail > 0) event.stopPropagation()
    }}
    onWheel={event => {
      if (!event.deltaX && !event.ctrlKey) event.currentTarget.scrollLeft += event.deltaY
    }}>
    {pages.map((page, index) => children(page, () => select(page), index < 9 ? index + 1 : undefined))}
  </div>
}
