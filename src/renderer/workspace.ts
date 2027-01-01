import { compactTabName, containsPane, taskLabel, terminalPanes } from '../shared/layout'
import type { AgentState, LayoutSnapshot, PaneTree, TerminalPage, TerminalSession, TerminalTab } from '../shared/types'
import type { Work } from '../shared/work'

export function showContextMenu(event: React.MouseEvent, menu: HTMLElement) {
  event.preventDefault()
  menu.showPopover()
  menu.style.left = Math.max(0, Math.min(event.clientX, window.innerWidth - menu.offsetWidth)) + 'px'
  menu.style.top = Math.max(0, Math.min(event.clientY, window.innerHeight - menu.offsetHeight)) + 'px'
}

export function loadPreference<T>(key: string, fallback: T): T {
  try {
    const value = localStorage.getItem(`munni.${key}`)
    return value === null ? fallback : JSON.parse(value) as T
  } catch {
    return fallback
  }
}

export function savePreference(key: string, value: unknown) {
  try {
    localStorage.setItem(`munni.${key}`, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}

export type Selection = { tabId: string; panes: Record<string, string> }

// A server restart replaces session IDs. Match the saved pane inside the
// same workspace, never an unrelated pane or the currently selected shell.
export function quickSession(snapshot: LayoutSnapshot, target: { tabId: string; paneId: string }) {
  const tab = snapshot.tabs.find(tab => tab.id === target.tabId)
  if (!target.paneId || !tab) return
  const leaf = tab.pages.flatMap(page => [...terminalPanes(page)]).find(pane => pane.id === target.paneId)
  if (leaf) return snapshot.sessions.find(session => session.id === leaf.sessionId &&
    session.paneId === leaf.id && session.processStatus === 'running')
}

export function agentLabel(session: TerminalSession, families: Map<string, Work>) {
  if (!session.agent || !session.taskId || !/^[1-9]\d*$/.test(session.name)) return session.name
  return families.get(session.taskId)?.nodes.find(node => node.id === session.taskId)?.title ?? session.name
}

// Older servers send either a number or the full Task title. Use a single
// unambiguous label, never the name of whichever split has focus.
export function terminalTabName(page: TerminalPage, index: number, sessions: Map<string, TerminalSession>, families: Map<string, Work>) {
  const saved = page.page?.name ?? String(index + 1)
  const numbered = /^[1-9]\d*$/.test(saved)
  if (numbered && loadPreference('manualTabNumber.' + pageId(page), '') === saved) return saved
  const titles = new Map<string, string>()
  for (const pane of terminalPanes(page)) {
    const session = sessions.get(pane.sessionId)
    if (!session?.taskId || session.processStatus !== 'running') continue
    const node = families.get(session.taskId)?.nodes.find(n => n.id === session.taskId)
    const title = node ? taskLabel(node.title) : session.name
    if (!session.agent && (!node || title !== session.name)) continue
    if (!numbered && saved !== title) return saved
    titles.set(session.taskId, node?.tabName ?? compactTabName(title))
  }
  return titles.size === 1 ? titles.values().next().value! : saved
}

export function sessionState(session?: TerminalSession, work?: Work, workspaceId?: string): AgentState {
  if (!session || session.processStatus !== 'running') return 'idle'
  // An async question can outlive a turn, even after its completion was seen.
  if (session.agentWait) return 'waiting'
  if (work?.open.some(note => note.taskId === session.taskId &&
    (!note.sessionId || note.sessionId === session.id) &&
    (!note.conversationRef || note.conversationRef === session.conversationRef) &&
    (!note.workspaceId || !workspaceId || note.workspaceId === workspaceId))) {
    return 'waiting'
  }
  return session.agent ? session.agentState ?? 'idle' : 'idle'
}

// A split tab has one destructive action, even when multiple agents are busy.
export function closePrompt(sessions: TerminalSession[], families: Map<string, Work>, tabName?: string) {
  const busy = sessions.flatMap(session => {
    if (!session.agent) return []
    const state = sessionState(session, session.taskId ? families.get(session.taskId) : undefined)
    if (state !== 'running' && state !== 'waiting') return []
    return [`‘${agentLabel(session, families)}’ · ${state === 'running' ? '작업 중' : '입력 또는 승인 대기 중'}`]
  })
  if (sessions.length > 1) {
    const warning = busy.length ? busy.join('\n') + '\n\n' : ''
    return warning + `‘${tabName}’ 탭의 세션 ${sessions.length}개와 실행 중인 프로세스를 모두 종료할까요?`
  }
  if (busy.length) return busy[0] + '\n\n지금 닫으면 에이전트의 작업이 중단돼요. 세션을 종료할까요?'
}

export function rememberPageFocus(tab: TerminalTab, paneId: string) {
  const page = tab.pages.find(tree => containsPane(tree, paneId))
  if (page) savePreference('pagePane.' + (page.page?.id ?? page.id), paneId)
}

export function pagePane(page: TerminalPage, current?: string) {
  if (current && containsPane(page, current)) return current
  const last = loadPreference<string | null>('pagePane.' + (page.page?.id ?? page.id), null)
  if (last && containsPane(page, last)) return last
  return terminalPanes(page).next().value!.id
}

export function pageId(page: TerminalPage) {
  return page.page?.id ?? page.id
}

// Only the strip is sorted. Keep the terminal DOM and the server's primary
// session in place, including when a split changes the root pane ID.
export function orderedPages(tab: TerminalTab, order = loadPreference<string[]>('pageOrder.' + tab.id, [])) {
  if (!Array.isArray(order) || !order.length) return tab.pages
  const remaining = new Map(tab.pages.map(page => [pageId(page), page]))
  const pages: TerminalPage[] = []
  for (const id of order) {
    const page = remaining.get(id)
    if (page) {
      pages.push(page)
      remaining.delete(id)
    }
  }
  return pages.concat([...remaining.values()])
}

export function activePane(tab: TerminalTab, selection?: Selection) {
  const paneId = selection?.panes[tab.id] ?? loadPreference<string | null>('lastPane.' + tab.id, null)
  if (paneId && tab.pages.some(page => containsPane(page, paneId))) return paneId
  return pagePane(orderedPages(tab)[0])
}

// Walk outwards from the removed leaf, preferring its sibling subtree.
function neighbors(page: PaneTree, id: string): string[] {
  if (page.kind === 'terminal') return []
  const left = containsPane(page.first, id)
  const sibling = [...terminalPanes(left ? page.second : page.first)].map(pane => pane.id)
  return [...neighbors(left ? page.first : page.second, id), ...(left ? sibling : sibling.reverse())]
}

function adjacent<T>(items: T[], index: number) {
  const result: T[] = []
  for (let distance = 1; distance < items.length; distance++) {
    if (index + distance < items.length) result.push(items[index + distance])
    if (index >= distance) result.push(items[index - distance])
  }
  return result
}

export function loadSelection(): Selection {
  const selection = loadPreference<Selection | null>('tabSelection', null)
  if (selection) return selection
  // Restore the last active tab and pane choices from the old per-Task sidebar.
  const saved = loadPreference<Record<string, Selection>>('layoutSelections', {})
  const key = loadPreference<string | null>('selectedTask', null) ?? 'general'
  const panes = Object.fromEntries(Object.values(saved).flatMap(item => Object.entries(item.panes)))
  return { tabId: saved[key]?.tabId ?? '', panes }
}

export function rememberSelection(tabs: TerminalTab[], saved: Selection, previous: TerminalTab[]): Selection {
  const panes: Record<string, string> = {}
  const oldTabs = new Map(previous.map(tab => [tab.id, tab]))
  const activeId = saved.panes[saved.tabId]
  let tabId = saved.tabId
  for (const tab of tabs) {
    const oldId = saved.panes[tab.id]
    let paneId = activePane(tab, saved)
    const old = oldTabs.get(tab.id)
    if (old && oldId && oldId !== paneId) {
      const previousPages = orderedPages(old)
      const index = previousPages.findIndex(page => containsPane(page, oldId))
      if (index >= 0) {
        const candidates = [
          ...neighbors(previousPages[index], oldId),
          ...adjacent(previousPages, index).flatMap(page => [pagePane(page), ...[...terminalPanes(page)].map(pane => pane.id)]),
        ]
        paneId = candidates.find(id => tab.pages.some(page => containsPane(page, id))) ?? paneId
      }
    }
    // A reopened session keeps its pane ID even in a different workspace.
    if (activeId && tab.pages.some(page => containsPane(page, activeId))) {
      tabId = tab.id
      paneId = activeId
    }
    if (paneId) panes[tab.id] = paneId
  }
  if (!panes[tabId]) {
    const index = previous.findIndex(tab => tab.id === tabId)
    const neighbor = index >= 0 ? adjacent(previous, index).find(tab => panes[tab.id]) : undefined
    tabId = neighbor?.id ?? tabs[0]?.id ?? ''
  }
  return { tabId, panes }
}
