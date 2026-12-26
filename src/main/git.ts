import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { readlink } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import { writeJson } from '../runtime/json-file'
import type { GitCommit, GitStatus, GitTarget, GitView } from '../shared/git'
import type { TerminalSession } from '../shared/types'
import type { ServerClient } from './server-client'

const run = promisify(execFile)
const hashPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

// A desktop app launched from another repository can inherit its Git context.
// Never use a remote to fill in missing objects in a partial clone.
async function git(directory: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const { stdout } = await run('git', [
    '--no-pager', '--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false',
    '-c', 'color.ui=false', '-C', directory, ...args,
  ], {
    encoding: 'utf8', timeout: 12000, maxBuffer: 8 * 1024 * 1024,
    env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
  })
  return stdout
}

async function rootOf(directory: string) {
  const root = (await git(directory, 'rev-parse', '--show-toplevel')).replace(/\n$/, '')
  if (!isAbsolute(root)) throw new Error('Invalid worktree')
  return root
}

async function statusOf(root: string): Promise<GitStatus> {
  const records = (await git(root, 'status', '--porcelain=v2', '--branch', '-z',
    '--no-ahead-behind', '--untracked-files=all', '--ignore-submodules=dirty')).split('\0')
  const status: GitStatus = { root, changed: 0 }
  for (let i = 0; i < records.length; i++) {
    const entry = records[i]
    if (entry.startsWith('# branch.oid ')) {
      const oid = entry.slice('# branch.oid '.length)
      if (hashPattern.test(oid)) status.head = oid
    } else if (entry.startsWith('# branch.head ')) {
      const name = entry.slice('# branch.head '.length)
      if (name !== '(detached)') status.branch = name
    } else if (/^[12u?] /.test(entry)) {
      status.changed++
      if (entry.startsWith('2 ')) i++ // Rename/copy has a second NUL-terminated path.
    }
  }
  return status
}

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
    const session = sessionId ? (await this.client.request('layout.snapshot', {})).sessions.find(s =>
      s.id === sessionId && s.taskId === taskId && s.processStatus === 'running') : undefined
    if (sessionId && !session) throw new Error('The selected terminal changed. Select the agent again.')
    const task = taskId ? await this.client.request('task.get', { taskId }) : undefined
    const key = JSON.stringify([taskId, session?.paneId])
    return { key, task, session }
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
    const { key } = await this.resolve(target)
    let root: string | undefined
    if (choose) {
      const selected = await choose()
      if (!selected) return false
      try { root = await rootOf(selected) }
      catch { throw new Error('Select a folder in a local Git worktree.') }
      if ((await this.resolve(target)).key !== key) throw new Error('The selected agent changed.')
    }
    const links = this.links()
    if (root) links[key] = root
    else delete links[key]
    writeJson(this.file, links)
    return true
  }
}
