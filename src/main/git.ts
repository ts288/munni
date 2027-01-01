import { terminalPanes } from '../shared/layout'
import { managedLocations } from '../runtime/group-git'
import type { Location } from './workspace-git'
import { git, hashPattern, rootOf, statusOf } from '../runtime/git-status'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { readlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { writeJson } from '../runtime/json-file'
import type { GitCommit, GitTarget, GitView } from '../shared/git'
import type { TerminalSession } from '../shared/types'
import type { ServerClient } from './server-client'

const run = promisify(execFile)
async function history(root: string, head: string, limit: number) {
  // Pin traversal to the exact HEAD returned by status, even during a checkout.
  const [log, refs] = await Promise.all([
    git(root, 'log', '--topo-order', '--no-show-signature', '--no-color', '--no-notes', '-z',
      '--format=%H%x00%P%x00%an%x00%at%x00%s', '-n', String(limit + 1), head, '--'),
    git(root, 'for-each-ref', '--format=%(objectname)%00%(refname:strip=2)', 'refs/heads/'),
  ])
  const branches = new Map<string, string[]>()
  for (const line of refs.split('\n')) {
    const [hash, name] = line.split('\0')
    if (!name) continue
    const names = branches.get(hash) ?? []
    names.push(name)
    branches.set(hash, names)
  }
  const fields = log.split('\0')
  const commits: GitCommit[] = []
  for (let i = 0; i + 4 < fields.length; i += 5) {
    if (commits.length === limit) return { commits, more: true }
    const [hash, parents, author, timestamp, subject] = fields.slice(i, i + 5)
    if (!hashPattern.test(hash)) throw new Error('Invalid Git log')
    commits.push({ hash, parents: parents ? parents.split(' ') : [], author, time: Number(timestamp) * 1000,
      subject, branches: branches.get(hash) ?? [] })
  }
  return { commits, more: false }
}

export async function readGit(directory: string, source: GitView['source'], limit: number): Promise<GitView> {
  const view: GitView = { directory, source }
  try {
    const root = await rootOf(directory)
    // If an explicitly linked worktree disappears, never silently use a parent repo.
    if (source === 'manual' && root !== directory) throw new Error('Worktree changed')
    view.status = await statusOf(root)
    if (limit && view.status.head) Object.assign(view, await history(root, view.status.head, limit))
  } catch (error) {
    view.error = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'Git is unavailable.' :
      view.status ? 'Could not read the local commit history.' : 'No readable Git worktree at this path.'
  }
  return view
}

export async function shellDirectory(session: TerminalSession) {
  if (!Number.isSafeInteger(session.pid) || session.pid <= 0) return
  try {
    if (process.platform === 'linux') return await readlink('/proc/' + session.pid + '/cwd')
    if (process.platform === 'darwin') {
      const { stdout } = await run('/usr/sbin/lsof', ['-a', '-p', String(session.pid), '-d', 'cwd', '-Fn0'], { timeout: 1500 })
      return stdout.split('\0').find(field => field.startsWith('n/'))?.slice(1)
    }
  } catch { /* A restricted or expired PTY may not expose its current path. */ }
}

export class Worktrees {
  constructor(private client: Pick<ServerClient, 'request'>, private file: string) {}

  private links(): Record<string, string> {
    return existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {}
  }

  // Only server-owned IDs cross IPC. The renderer cannot pass a path or a command.
  private async resolve(target: GitTarget) {
    const { taskId, sessionId } = target
    if ((!taskId && !sessionId) || (taskId !== undefined && typeof taskId !== 'string') ||
        (sessionId !== undefined && typeof sessionId !== 'string')) throw new Error('Invalid Git target')
    const snapshot = sessionId ? await this.client.request('layout.snapshot', {}) : undefined
    const session = snapshot?.sessions.find(s =>
      s.id === sessionId && s.taskId === taskId && s.processStatus === 'running')
    const tabId = snapshot?.tabs?.find(tab => tab.pages.some(page =>
      [...terminalPanes(page)].some(pane => pane.sessionId === sessionId)))?.id
    if (sessionId && !session) throw new Error('The selected terminal changed. Select the agent again.')
    const task = taskId ? await this.client.request('task.get', { taskId }) : undefined
    const key = JSON.stringify([taskId, session?.paneId])
    return { key, task, session, tabId }
  }

  async locations(tabId: string) {
    if (typeof tabId !== 'string' || !tabId) throw new Error('Invalid workspace')
    const snapshot = await this.client.request('layout.snapshot', {})
    const tab = snapshot.tabs.find(tab => tab.id === tabId)
    if (!tab) throw new Error('Workspace no longer exists')
    const links = this.links()
    const locations: Location[] = []
    const errors: string[] = []
    // Retain the workspace of an explicit pane connection after the pane exits.
    // Older files lack this metadata, so only use their live pane or Task keys.
    for (const [scope, id] of Object.entries(links)) {
      if (!scope.startsWith('workspace:') || id !== tabId) continue
      const key = scope.slice('workspace:'.length)
      const [, paneId] = JSON.parse(key)
      if (links[key] && !snapshot.sessions.some(s => s.paneId === paneId)) {
        locations.push({directory:links[key], source:'manual'})
      }
    }
    const tasks = new Set<string>()
    if (tab.taskId) tasks.add(tab.taskId)
    for (const page of tab.pages) for (const pane of terminalPanes(page)) {
      const session = snapshot.sessions.find(s => s.id === pane.sessionId)
      if (!session) continue
      const manual = links[JSON.stringify([session.taskId, session.paneId])]
      if (manual) locations.push({ directory: manual, source: 'manual' })
      if (session.taskId) tasks.add(session.taskId)
      if (session.processStatus !== 'running') continue
      const cwd = session.agentCwd ?? await shellDirectory(session) ?? session.initialCwd
      locations.push({ directory: cwd, source: session.agentCwd ? 'agent' : 'terminal' })
    }
    for (const taskId of tasks) {
      try {
        const task = await this.client.request('task.get', { taskId })
        if (task.parentTaskId) tasks.add(task.parentTaskId)
        const manual = links[JSON.stringify([taskId, null])]
        if (manual) locations.push({ directory: manual, source: 'manual' })
        locations.push({ directory: task.effectiveWorkingDirectory, source: 'task' })
        const plan = await this.client.request('plan.show', { taskId })
        if (!plan || plan.status !== 'confirmed') continue
        for (const group of plan.groups ?? []) if (group.repository) {
          try { locations.push(...managedLocations(plan, group)) }
          catch { errors.push(group.title + ' · 계획 worktree 확인 실패') }
        }
        for (const worker of plan.workers) {
          if (worker.worktree) locations.push({ directory: resolve(task.effectiveWorkingDirectory, worker.worktree), source: 'plan' })
          const saved = links[JSON.stringify([worker.taskId, null])]
          if (saved) locations.push({ directory: saved, source: 'manual' })
        }
      } catch { errors.push('연결된 Task의 Git 위치를 확인하지 못했어요.') }
    }
    return { locations, errors }
  }

  async read(target: GitTarget, limit: number): Promise<GitView> {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > 2000) throw new Error('Invalid Git history length')
    const { key, task, session } = await this.resolve(target)
    const manual = this.links()[key]
    if (manual) return readGit(manual, 'manual', limit)
    if (session?.agentCwd) return readGit(session.agentCwd, 'agent', limit)
    const current = session && await shellDirectory(session)
    if (current && (!task || current !== session?.initialCwd)) return readGit(current, 'terminal', limit)
    // Older servers have no agentCwd. An agent started in a linked worktree
    // can still have the parent repository as its inherited Task directory.
    if (session?.agent && task && session.initialCwd !== task.effectiveWorkingDirectory) {
      const live = await readGit(current ?? session.initialCwd, 'terminal', limit)
      if (live.status) return live
    }
    if (task) {
      if (!task.workingDirectory && task.parentTaskId) {
        const plan = await this.client.request('plan.show', { taskId: task.parentTaskId }).catch(() => null)
        const planned = plan?.workers.find(w => w.taskId === task.id)?.worktree
        if (planned) return readGit(resolve(task.effectiveWorkingDirectory, planned), 'plan', limit)
      }
      return readGit(task.effectiveWorkingDirectory, 'task', limit)
    }
    return readGit(session!.initialCwd, 'terminal', limit)
  }

  async connect(target: GitTarget, choose: (() => Promise<string | undefined>) | undefined) {
    const { key, tabId } = await this.resolve(target)
    let root: string | undefined
    if (choose) {
      const selected = await choose()
      if (!selected) return false
      try { root = await rootOf(selected) }
      catch { throw new Error('Select a folder in a local Git worktree.') }
      const verified = await this.resolve(target)
      if (verified.key !== key || verified.tabId !== tabId) throw new Error('The selected agent changed.')
    }
    const links = this.links()
    if (root && tabId) links['workspace:' + key] = tabId
    else delete links['workspace:' + key]
    if (root) links[key] = root
    else delete links[key]
    writeJson(this.file, links)
    return true
  }
}
