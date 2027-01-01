import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { conversationKey } from '../runtime/conversation-store'
import { hashPattern, rootOf, statusOf } from '../runtime/git-status'
import { writeJson } from '../runtime/json-file'
import type { Activity } from '../shared/work'
import type { ServerEvent } from '../shared/protocol'
import type { AgentIdentity } from '../shared/types'
import { brief, requestKinds, requestStates, type CommitLink, type BoardChange, type RequestBoard,
  type RequestCatalog, type RequestItem, type RequestResult, type RequestTurn, type RequestStart } from '../shared/requests'

function threadKey(agent: AgentIdentity) {
  return createHash('sha256').update(conversationKey(agent)).digest('hex')
}

async function snapshot(directory: string) {
  try {
    const paths = new Set<string>()
    const status = await statusOf(await rootOf(directory), paths)
    return { status, paths }
  } catch { return undefined }
}

type Ticket = {
  tabId: string
  id: string
  thread: string
  turnId?: string
  reviewed?: { revision: number; taskId: string | null }
}
type Active = Ticket & {
  directory: string
  before: ReturnType<typeof snapshot>
}

function groupTitle(board: RequestBoard, text: string, except?: string) {
  if (typeof text !== 'string') throw new Error('그룹 이름을 입력해 주세요.')
  const title = text.normalize().replace(/\s+/g, ' ').trim()
  const key = (value: string) => value.normalize('NFKC').replace(/\s+/g, '').toLowerCase()
  if (!title || title.length > 60 || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(title) || key(title) === '미분류') {
    throw new Error('미분류 이외의 그룹 이름을 60자 이내로 입력해 주세요.')
  }
  if (board.groups.some(g => g.id !== except && key(g.title) === key(title))) throw new Error('이미 있는 그룹입니다. 기존 그룹을 선택해 주세요.')
  return title
}

function createGroup(board: RequestBoard, text: string) {
  const group = { id: randomUUID(), title: groupTitle(board, text) }
  board.groups.push(group)
  return group.id
}

function requireGroup(board: RequestBoard, id: string) {
  const group = board.groups.find(g => g.id === id)
  if (!group) throw new Error('그룹을 찾지 못했어요. 목록을 다시 확인해 주세요.')
  return group
}

function requireItem(board: RequestBoard, id: string) {
  const item = board.items.find(item => item.id === id)
  if (!item) throw new Error('작업을 찾지 못했어요.')
  return item
}

function subject(title: string) {
  const result = brief(title)
  if (!result) throw new Error('작업 이름을 입력해 주세요.')
  return result
}

function findTurn(board: RequestBoard, id: string) {
  const item = board.items.find(item => item.turns.some(turn => turn.id === id))
  const turn = item?.turns.find(turn => turn.id === id)
  if (turn && item) return { item, turn }
}

// A request is independent of a planned Task. Only live, verified PTYs can append reports.
// Synchronous copy-on-write keeps UI edits and asynchronous Git observations serialized.
export class RequestStore {
  private boards = new Map<string, RequestBoard>()
  private pending = new Map<string, Ticket>()
  private active = new Map<string, Active>()

  constructor(private directory: string, private emit: (event: ServerEvent) => void) {}

  private file(tabId: string) {
    if (!/^[a-z0-9_-]{1,128}$/i.test(tabId)) throw new Error('Invalid workspace')
    return join(this.directory, tabId + '.json')
  }

  show(tabId: string) {
    const cached = this.boards.get(tabId)
    if (cached) return cached
    let board: RequestBoard
    try {
      board = JSON.parse(readFileSync(this.file(tabId), 'utf8'))
      if (board.tabId !== tabId || !Array.isArray(board.items) || typeof board.enabled !== 'boolean' ||
          !Number.isSafeInteger(board.revision)) throw new Error('Invalid workspace requests')
      // Older workspaces have no topics. Keep their items intact in the ungrouped section.
      if (board.groups === undefined) board.groups = []
      if (!Array.isArray(board.groups) || board.groups.some(g => !g?.id || typeof g.title !== 'string') ||
          board.items.some(item => !item?.turns?.length || (item.groupId && !board.groups.some(g => g.id === item.groupId)))) {
        throw new Error('Invalid request groups')
      }
      board.commitLinks ??= []
      if (!Array.isArray(board.commitLinks)) throw new Error('Invalid commit links')
      const turnIds = new Set(board.items.flatMap(item => item.turns.map(turn => turn.id)))
      const keys = new Set<string>()
      for (const link of board.commitLinks) {
        const key = link?.repoId + ':' + link?.sha
        if (!link || typeof link.sha !== 'string' || !hashPattern.test(link.sha) ||
            typeof link.repoId !== 'string' || !hashPattern.test(link.repoId) || typeof link.title !== 'string' ||
            typeof link.repository !== 'string' || !Number.isSafeInteger(link.time) || keys.has(key) ||
            (link.requestId !== undefined ? link.taskId !== undefined || !turnIds.has(link.requestId) :
              typeof link.taskId !== 'string' || !link.taskId)) throw new Error('Invalid commit links')
        keys.add(key)
      }
      // An interrupted server cannot vouch for work still running in a previous process.
      for (const item of board.items) for (const turn of item.turns) {
        if (turn.status === 'in_progress') turn.status = 'review'
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      board = { tabId, enabled: true, revision: 0, groups: [], items: [], commitLinks: [] }
    }
    this.boards.set(tabId, board)
    return board
  }

  hasHistory(tabId: string) {
    try {
      const board = this.show(tabId)
      // Keep explicit settings (including opt-outs) without saving every untouched workspace.
      return board.revision > 0 || !!board.items.length || !!board.groups.length || !!board.commitLinks?.length
    } catch { return false }
  }

  checkCommit(tabId: string, sessionId: string, requestId?: string, currentTask?: string | null) {
    const board = this.show(tabId)
    if (!board.enabled) throw new Error('Request recording is off')
    const entry = this.active.get(sessionId)
    const turn = requestId ? findTurn(board, requestId)?.turn : undefined
    if (requestId ? entry?.tabId !== tabId || entry.id !== requestId || !turn : !!entry) {
      throw new Error('Expected the active request for this session')
    }
    if (currentTask !== undefined && turn?.taskId && turn.taskId !== currentTask) {
      throw new Error('The Task for this request changed')
    }
  }

  // Called synchronously after rechecking the caller. Never reuse the pre-Git snapshot.
  register(tabId: string, sessionId: string, link: CommitLink) {
    this.checkCommit(tabId, sessionId, link.requestId)
    const board = structuredClone(this.show(tabId))
    const links = board.commitLinks ??= []
    const existing = links.find(l => l.repoId === link.repoId && l.sha === link.sha)
    if (existing) {
      if (existing.requestId !== link.requestId || existing.taskId !== link.taskId) throw new Error('Commit already registered to a different owner')
      return existing
    }
    links.push(link)
    this.save(board)
    return link
  }

  removeTask(taskId: string) {
    if (!existsSync(this.directory)) return
    for (const file of readdirSync(this.directory)) {
      if (!/^[a-z0-9_-]+\.json$/i.test(file)) continue
      const board = this.show(file.slice(0, -5))
      if (board.commitLinks?.some(link => link.taskId === taskId)) {
        this.save({ ...board, commitLinks: board.commitLinks.filter(link => link.taskId !== taskId) })
      }
    }
  }

  private save(board: RequestBoard) {
    const turns = new Set(board.items.flatMap(item => item.turns.map(turn => turn.id)))
    const links = board.commitLinks ?? []
    const keptTasks = new Set(links.filter(link => link.taskId).slice(-500))
    board.commitLinks = links.filter(link => link.requestId ? turns.has(link.requestId) : keptTasks.has(link))
    board.revision++
    writeJson(this.file(board.tabId), board)
    this.boards.set(board.tabId, board)
    this.emit({ event: 'requests.changed', tabId: board.tabId })
    return board
  }

  change(change: BoardChange) {
    const board = structuredClone(this.show(change.tabId))
    if (board.revision !== change.revision) throw new Error('작업 목록이 변경됐어요. 다시 시도해 주세요.')
    if (change.action === 'record') {
      if (typeof change.enabled !== 'boolean') throw new Error('Invalid recording preference')
      board.enabled = change.enabled
      if (!board.enabled) {
        for (const item of board.items) for (const turn of item.turns) {
          if (turn.status === 'in_progress') turn.status = 'review'
        }
      }
    } else if (change.action === 'createGroup') {
      const id = createGroup(board, change.title)
      if (change.itemId !== undefined) requireItem(board, change.itemId).groupId = id
    } else if (change.action === 'renameGroup') {
      requireGroup(board, change.id).title = groupTitle(board, change.title, change.id)
    } else if (change.action === 'removeGroup') {
      const group = requireGroup(board, change.id)
      board.groups.splice(board.groups.indexOf(group), 1)
      for (const item of board.items) if (item.groupId === group.id) delete item.groupId
    } else {
      const item = requireItem(board, change.id)
      const remove = () => board.items.splice(board.items.indexOf(item), 1)
      switch (change.action) {
        case 'move':
          if (change.groupId === null) delete item.groupId
          else item.groupId = requireGroup(board, change.groupId).id
          break
        case 'status':
          if (!requestStates.includes(change.status) || change.status === 'in_progress') throw new Error('Invalid status')
          item.turns.at(-1)!.status = change.status
          item.turns.at(-1)!.manualStatus = true
          break
        case 'rename':
          item.title = subject(change.title)
          break
        case 'remove':
          remove()
          break
        case 'split': {
          const index = item.turns.findIndex(turn => turn.id === change.turnId)
          if (index < 1) throw new Error('분리할 지시를 선택해 주세요.')
          const turns = item.turns.splice(index)
          board.items.unshift({ id: randomUUID(), title: turns[0].subject, groupId: item.groupId, turns })
          break
        }
        case 'merge': {
          const target = board.items.find(other => other.id === change.target && other !== item)
          if (!target) throw new Error('합칠 작업을 선택해 주세요.')
          target.turns = target.turns.concat(item.turns).sort((a, b) => a.at - b.at)
          remove()
          break
        }
        default: throw new Error('Invalid workspace change')
      }
    }
    this.save(board)
    if (!board.enabled) {
      for (const [id, ticket] of this.pending) if (ticket.tabId === board.tabId) this.pending.delete(id)
    }
    for (const [sessionId, entry] of this.active) {
      if (entry.tabId === board.tabId && (!board.enabled || !findTurn(board, entry.id))) this.active.delete(sessionId)
    }
    return board
  }

  // A submitted message only opens a short-lived opportunity to record work.
  // No user text, persistent record, Git process or UI event is produced here.
  prepare(tabId: string, sessionId: string, agent: AgentIdentity, turnId?: string) {
    const board = this.show(tabId)
    if (!board.enabled) return
    const thread = threadKey(agent)
    if (turnId !== undefined) {
      if (typeof turnId !== 'string' || !/^[\w.-]{1,160}$/.test(turnId)) return
      const pending = this.pending.get(sessionId)
      if (pending?.thread === thread && pending.turnId === turnId && pending.tabId === tabId) return { ticket: pending.id }
      if (board.items.some(item => item.turns.some(t => t.thread === thread && t.turnId === turnId))) return
    }
    this.finish(sessionId)
    const ticket = randomUUID()
    this.pending.set(sessionId, { tabId, id: ticket, thread, turnId })
    return { ticket }
  }

  reviewedTicket(sessionId: string, turnId: string) {
    const entry = this.pending.get(sessionId)
    if (!entry?.reviewed || entry.turnId !== turnId) throw new Error('Run munni request list again for the current turn')
    return entry.id
  }

  private ticket(sessionId: string, id?: string) {
    const entry = this.pending.get(sessionId)
    if (!entry || entry.id !== id || !this.show(entry.tabId).enabled) throw new Error('This tracking ticket is no longer available')
    return entry
  }

  private canContinue(item: RequestItem, taskId: string | null) {
    const last = item.turns.at(-1)!
    return (last.taskId ?? null) === taskId && !item.turns.some(t => this.active.get(t.sessionId)?.id === t.id)
  }

  list(sessionId: string, ticket: string, taskId: string | null): RequestCatalog {
    const entry = this.ticket(sessionId, ticket)
    const board = this.show(entry.tabId)
    entry.reviewed = { revision: board.revision, taskId }
    return {
      revision: board.revision, groups: board.groups,
      items: board.items.map(item => {
        const last = item.turns.at(-1)!
        return { id: item.id, title: item.title, groupId: item.groupId ?? null, kind: last.kind, status: last.status,
          sameConversation: last.thread === entry.thread, canContinue: this.canContinue(item, taskId) }
      }),
    }
  }

  start(input: RequestStart, taskId: string | null, directory: string, provider: AgentIdentity['provider']) {
    const { link: { sessionId }, ticket, revision, kind, itemId, groupId, newGroup } = input
    const entry = this.ticket(sessionId, ticket)
    const { thread, turnId, tabId, reviewed } = entry
    const board = structuredClone(this.show(tabId))
    if (!reviewed || reviewed.taskId !== taskId || reviewed.revision !== revision || revision !== board.revision) {
      throw new Error('Stale or missing workspace view. Run munni request list again and choose from the current groups and items.')
    }
    const targets = [itemId, groupId, newGroup].filter(t => t !== undefined)
    if (!requestKinds.includes(kind) || targets.length !== 1 || typeof targets[0] !== 'string' || !targets[0]) {
      throw new Error('Choose one request kind and exactly one destination')
    }
    const title = subject(input.title)
    const turn: RequestTurn = { id: entry.id, thread, provider, sessionId, taskId: taskId ?? undefined,
      subject: title, at: Date.now(), kind, turnId, status: 'in_progress' }
    if (itemId) {
      const item = requireItem(board, itemId)
      if (!this.canContinue(item, taskId)) throw new Error('This item cannot be continued in this terminal')
      item.turns.push(turn)
    } else {
      const destination = groupId ? requireGroup(board, groupId).id : createGroup(board, brief(newGroup!, 60))
      board.items.unshift({ id: randomUUID(), title, groupId: destination, turns: [turn] })
    }
    // Bound local history and IPC frames. Do not prune active turns.
    const turns = board.items.flatMap(item => item.turns).sort((a, b) => b.at - a.at)
    if (turns.length > 500) {
      const keep = new Set(turns.slice(0, 500))
      for (const item of board.items) item.turns = item.turns.filter(t => keep.has(t) || this.active.get(t.sessionId)?.id === t.id)
      board.items = board.items.filter(item => item.turns.length)
    }
    this.save(board)
    // Take the baseline before returning control to the agent. Omit evidence if Git is slow.
    const before = Promise.race([snapshot(directory), delay(650, undefined, { ref: false })])
    this.pending.delete(sessionId)
    this.active.set(sessionId, { ...entry, directory, before })
    return before.then(() => ({ id: turn.id }))
  }

  update(sessionId: string, id: string, result: RequestResult, taskId?: string) {
    const entry = this.active.get(sessionId)
    if (!entry || entry.id !== id) throw new Error('This request is no longer active')
    const board = structuredClone(this.show(entry.tabId))
    const found = findTurn(board, id)
    if (!board.enabled || !found) throw new Error('Request recording is off')
    const { turn } = found
    if (turn.taskId && turn.taskId !== taskId) throw new Error('The Task for this request changed')
    const summary = brief(result.summary, 280)
    if (!summary || !requestStates.includes(result.status) ||
        (result.test !== undefined && !['passed', 'failed'].includes(result.test)) ||
        (result.deploy !== undefined && !['deployed', 'failed'].includes(result.deploy))) throw new Error('Invalid request result')
    if (taskId) turn.taskId = taskId
    turn.summary = summary
    if (result.reason) turn.reason = brief(result.reason, 280)
    if (result.verification) turn.verification = brief(result.verification, 280)
    if (!turn.manualStatus) turn.status = result.status
    if (result.test) turn.test = result.test
    if (result.deploy) turn.deploy = result.deploy
    this.save(board)
  }

  linkTask(tabId: string, sessionId: string, taskId: string, requestId = this.active.get(sessionId)?.id) {
    if (!requestId) return
    const board = structuredClone(this.show(tabId))
    const found = findTurn(board, requestId)
    if (!found || found.turn.sessionId !== sessionId || found.turn.taskId) return
    found.turn.taskId = taskId
    this.save(board)
  }

  // Only use existing structured results from the same Task and live turn. Never copy evidence or logs.
  observe(activity: Activity) {
    const entry = activity.sessionId && this.active.get(activity.sessionId)
    if (!entry || !['test', 'turn', 'change', 'decision'].includes(activity.kind)) return
    const board = structuredClone(this.show(entry.tabId))
    const turn = findTurn(board, entry.id)?.turn
    if (!turn || turn.taskId !== activity.taskId || !board.enabled) return
    if (activity.kind === 'turn' && !turn.summary) turn.summary = brief(activity.summary, 280)
    else if (activity.run && activity.run.status !== 'skipped') {
      turn.test = activity.run.status
      turn.verification = brief(activity.summary, 280)
    } else if (activity.reason && (activity.kind === 'change' || activity.kind === 'decision')) {
      turn.reason = brief(activity.reason, 280)
    }
    else return
    this.save(board)
  }

  *activeSessions() {
    yield* this.pending.keys()
    yield* this.active.keys()
  }

  stale(sessionId: string, turnId?: string) {
    const activeId = (this.pending.get(sessionId) ?? this.active.get(sessionId))?.turnId
    return !!turnId && !!activeId && turnId !== activeId
  }

  owns(sessionId: string, agent: AgentIdentity, tabId: string) {
    const entry = this.pending.get(sessionId) ?? this.active.get(sessionId)
    return entry?.tabId === tabId && entry.thread === threadKey(agent)
  }

  finish(sessionId: string, interrupted = false) {
    this.pending.delete(sessionId)
    const entry = this.active.get(sessionId)
    if (!entry) return
    this.active.delete(sessionId)
    const board = structuredClone(this.show(entry.tabId))
    const found = findTurn(board, entry.id)
    if (!board.enabled || !found) return
    if (found.turn.status === 'in_progress') {
      found.turn.status = interrupted ? 'interrupted' : 'review'
      this.save(board)
    }
    void this.compare(entry).catch(error => console.error('Could not save Git observation', error))
  }

  private async compare(entry: Active) {
    const [before, after] = await Promise.all([entry.before, snapshot(entry.directory)])
    if (!before || !after || before.status.root !== after.status.root) return
    const board = structuredClone(this.show(entry.tabId))
    const found = findTurn(board, entry.id)
    if (!board.enabled || !found) return
    const { head, branch, ahead } = after.status
    const paths = [...after.paths].filter(path => !before.paths.has(path))
    found.turn.git = { head, branch: branch?.slice(0, 120), ahead, previousHead: before.status.head,
      count: paths.length, files: paths.slice(0, 20).map(path => path.slice(0, 160)) }
    this.save(board)
  }
}
