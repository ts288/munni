import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { terminalName, terminalPanes } from '../shared/layout'
import type { AgentIdentity, Axis, LayoutSnapshot, PageInfo, PaneTree, TerminalSession, TerminalTab } from '../shared/types'
import { conversationKey } from './conversation-store'
import { writeJson } from './json-file'

export type SavedAgent = AgentIdentity & { cwd?: string; transcriptPath?: string }
export type RestoreTarget = { taskId: string; agent: SavedAgent }

// Pane IDs belong to the UI. A live session ID, PID, command, or terminal
// buffer must never be used to recreate a process after a server restart.
export type SavedTerminal = {
  kind: 'terminal'; id: string; name: string; cwd: string; taskId?: string
  agent?: SavedAgent
  quick?: true
  inherited?: true
}
type Tree<T> = T | { kind: 'split'; id: string; direction: Axis; first: Tree<T>; second: Tree<T> }
type Leaf = Extract<PaneTree, { kind: 'terminal' }>
type Page<T> = Tree<T> & { page?: PageInfo }
export type SavedTab = { id: string; name: string; primaryPaneId?: string; pages: Page<SavedTerminal>[] }

export function *savedTerminals(pages: SavedTab['pages']): Generator<SavedTerminal> {
  for (const page of pages) {
    if (page.kind === 'terminal') yield page
    else yield* savedTerminals([page.first, page.second])
  }
}

function mapPage<A extends { kind: 'terminal' }, B extends { kind: 'terminal' }>(
  page: Page<A>, visit: (leaf: A) => B | undefined,
): Page<B> | undefined {
  const tree = mapTree<A, B>(page, visit)
  return tree && page.page ? { ...tree, page: page.page } : tree
}

// Collapse a split if only one side is still open or could be restored.
function mapTree<A extends { kind: 'terminal' }, B extends { kind: 'terminal' }>(
  tree: Tree<A>, visit: (leaf: A) => B | undefined,
): Tree<B> | undefined {
  if (tree.kind === 'terminal') return visit(tree)
  const first = mapTree(tree.first, visit)
  const second = mapTree(tree.second, visit)
  if (!first || !second) return first ?? second
  return { kind: 'split', id: tree.id, direction: tree.direction, first, second }
}

type Capture = (sessionId: string, taskId?: string) => Pick<SavedTerminal, 'agent' | 'taskId' | 'inherited'> | undefined

export function saveTab(tab: TerminalTab, sessions: Map<string, TerminalSession>, capture?: Capture): SavedTab {
  const pages = tab.pages.map(page => mapPage<Leaf, SavedTerminal>(page, leaf => {
    const session = sessions.get(leaf.sessionId)
    if (session?.processStatus !== 'running') return
    const target = capture?.(session.id, session.taskId)
    const agent = target?.agent
    return {
      kind: 'terminal', id: leaf.id, name: session.name, cwd: session.initialCwd,
      taskId: target?.taskId ?? session.taskId, quick: session.quick, inherited: target?.inherited,
      agent: agent && { provider: agent.provider, conversationId: agent.conversationId, cwd: agent.cwd,
        transcriptPath: session.quick && agent.provider === 'claude' ? agent.transcriptPath : undefined },
    }
  })).filter(page => page !== undefined)
  return { id: tab.id, name: tab.name, primaryPaneId: sessions.get(tab.primarySessionId)?.paneId, pages }
}

export function saveLayout(directory: string, snapshot: LayoutSnapshot, capture?: Capture) {
  const sessions = new Map(snapshot.sessions.map(session => [session.id, session]))
  const tabs = snapshot.tabs.map(tab => saveTab(tab, sessions, capture)).filter(tab => tab.pages.length)
  writeJson(join(directory, 'layout.json'), { version: 2, tabs })
}

export function validateTab(tab: SavedTab, ids = new Set<string>()) {
  function checkId(id: string) {
    if (typeof id !== 'string' || !/^[\da-f-]{36}$/i.test(id) || ids.has(id)) throw new Error('Invalid layout ID')
    ids.add(id)
  }
  function checkTree(tree: Tree<SavedTerminal>) {
    checkId(tree.id)
    if (tree.kind === 'terminal') {
      terminalName(tree.name)
      if ((tree.quick !== undefined && tree.quick !== true) || (tree.inherited !== undefined && tree.inherited !== true) ||
          !isAbsolute(tree.cwd) || (tree.taskId !== undefined && typeof tree.taskId !== 'string')) {
        throw new Error('Invalid saved terminal')
      }
      if (tree.agent) {
        conversationKey(tree.agent)
        if (tree.agent.transcriptPath !== undefined && (!tree.quick || !isAbsolute(tree.agent.transcriptPath))) {
          throw new Error('Invalid quick transcript path')
        }
        if (tree.agent.cwd !== undefined && !isAbsolute(tree.agent.cwd)) throw new Error('Invalid agent directory')
      }
    } else {
      if (tree.kind !== 'split' || !['horizontal', 'vertical'].includes(tree.direction)) throw new Error('Invalid split')
      checkTree(tree.first)
      checkTree(tree.second)
    }
  }
  checkId(tab.id)
  terminalName(tab.name, 'Workspace')
  if (!Array.isArray(tab.pages)) throw new Error('Invalid workspace pages')
  for (const tree of tab.pages) {
    if (tree.page !== undefined) {
      checkId(tree.page.id)
      terminalName(tree.page.name, 'Tab')
    }
    checkTree(tree)
  }
}

function readLayout(directory: string): SavedTab[] {
  const saved = JSON.parse(readFileSync(join(directory, 'layout.json'), 'utf8'))
  if (![1, 2].includes(saved?.version) || !Array.isArray(saved.tabs)) throw new Error('Invalid workspace layout')
  const ids = new Set<string>()
  for (const tab of saved.tabs) validateTab(tab, ids)
  return saved.tabs
}

export function savedTerminal(directory: string, tabId: string, paneId: string) {
  const tab = readLayout(directory).find(tab => tab.id === tabId)
  if (tab) for (const pane of savedTerminals(tab.pages)) if (pane.id === paneId) return pane
}

export function restoreTab(tab: SavedTab, visit: (pane: SavedTerminal) => Leaf | undefined) {
  let primary: string | undefined
  const pages = tab.pages.map(page => mapPage<SavedTerminal, Leaf>(page, pane => {
    const leaf = visit(pane)
    if (pane.id === tab.primaryPaneId) primary = leaf?.sessionId
    return leaf
  })).filter(page => page !== undefined)
  if (!pages.length) return
  const primarySessionId = primary ?? terminalPanes(pages[0]).next().value!.sessionId
  return { id: tab.id, name: tab.name, primarySessionId, pages }
}

export function restoreLayout(directory: string, start: (tabId: string, pane: SavedTerminal) => string,
  failed: () => void) {
  let saved: SavedTab[]
  try {
    saved = readLayout(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      failed()
      console.error('Could not load workspace layout', error)
    }
    return []
  }
  return saved.map(tab => restoreTab(tab, pane => {
    try {
      return { kind: 'terminal', id: pane.id, sessionId: start(tab.id, pane) }
    } catch (error) {
      failed()
      console.error('Could not restore terminal', pane.id, error)
    }
  })).filter(tab => tab !== undefined)
}
