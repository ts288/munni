import { useLayoutEffect, useRef, useState } from 'react'
import type { Filter } from './issues'
import type { Links, RepoChoice } from './repositories'

export class QueryOrder {
  private serial = 0
  begin(tabId: string) {
    const ticket = ++this.serial
    return (response: string) => response === tabId && ticket === this.serial
  }
  invalidate() {
    this.serial++
  }
}

interface Page {
  selection?: string
  turnId?: string
  filter: Filter
  collapsed: string[]
  search: string
  repositoryMode: boolean
  choice: RepoChoice
}

export const initialPage: Page = { filter: 'all', search: '', collapsed: [], repositoryMode: false, choice: {} }

export function issueDestination(page: Page, turnId: string, links: Links): Page {
  const item = links.owners.get(turnId)
  return {
    ...page,
    turnId,
    selection: item?.id,
    search: '',
    filter: 'all',
    repositoryMode: false,
    collapsed: page.collapsed.filter(id => id !== (item?.groupId ?? '')),
  }
}

const focusKeys = ['data-origin', 'data-sha', 'data-link', 'data-issue', 'data-repo']
const list = () => document.querySelector<HTMLElement>('.requests')
const inspector = () => document.querySelector<HTMLElement>('.request-inspector')
function location() {
  const active = document.activeElement
  const attr = focusKeys.find(key => active?.hasAttribute(key))
  return { top: list()?.scrollTop, side: inspector()?.scrollTop, attr, id: attr && active?.getAttribute(attr) }
}
type Position = ReturnType<typeof location>
type Entry = { page: Page; position: Position; panel: boolean }

export function useBoardNavigation(tabId?: string) {
  const [pages, setPages] = useState<Record<string, Page>>({})
  const stack = useRef(new Map<string, Entry[]>())
  const frame = useRef<number>(0)
  const positions = useRef(new Map<string, Position>())
  const page = (tabId && pages[tabId]) || initialPage
  const history = (tabId && stack.current.get(tabId)) || []
  function update(next: Partial<Page>) {
    if (tabId) setPages(old => ({ ...old, [tabId]: { ...initialPage, ...old[tabId], ...next } }))
  }
  function visit(next: Partial<Page>, panel: boolean) {
    if (!tabId) return
    stack.current.set(tabId, [...history.slice(-29), { page, position: location(), panel }])
    update(next)
  }
  function restore(position: Position) {
    const { top, side, attr, id } = position
    if (attr && id)
      document.querySelector<HTMLElement>('[' + attr + '="' + CSS.escape(id) + '"]')?.focus({ preventScroll: true })
    if (top != null) list()?.scrollTo(0, top)
    if (side != null) inspector()?.scrollTo(0, side)
  }
  function back() {
    const entry = history.pop()
    if (!entry) return
    update({ ...entry.page, turnId: entry.page.turnId, selection: entry.page.selection })
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => restore(entry.position))
    return entry
  }
  useLayoutEffect(() => {
    if (!tabId) return
    const prior = positions.current.get(tabId)
    const remember = (e: Event) => {
      if (e.target instanceof HTMLElement && e.target.closest('.requests,.request-inspector')) {
        positions.current.set(tabId, location())
      }
    }
    if (prior) frame.current = requestAnimationFrame(() => restore(prior))
    document.addEventListener('scroll', remember, true)
    document.addEventListener('focusin', remember, true)
    return () => {
      cancelAnimationFrame(frame.current)
      document.removeEventListener('scroll', remember, true)
      document.removeEventListener('focusin', remember, true)
    }
  }, [tabId])
  return { page, update, visit, back, canBack: !!history.length }
}
