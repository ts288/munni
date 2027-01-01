import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { brief } from '../shared/requests'
import { basename, dirname, isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import type { GitStatus, GitFile } from '../shared/git'

const run = promisify(execFile)
export const hashPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

// A desktop app launched from another repository can inherit its Git context.
// Never use a remote to fill in missing objects in a partial clone.
export async function git(directory: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const { stdout } = await run('git', [
    '--no-pager', '--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false',
    '-c', 'color.ui=false', '-C', directory, ...args,
  ], {
    encoding: 'utf8', timeout: 12000, maxBuffer: 8 * 1024 * 1024,
    env: { ...env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
  })
  return stdout
}

export async function rootOf(directory: string) {
  const root = (await git(directory, 'rev-parse', '--show-toplevel')).replace(/\n$/, '')
  if (!isAbsolute(root)) throw new Error('Invalid worktree')
  return root
}

export async function statusOf(root: string, paths?: Set<string>, files?: GitFile[]): Promise<GitStatus> {
  const records = (await git(root, 'status', '--porcelain=v2', '--branch', '-z',
    paths ? '--ahead-behind' : '--no-ahead-behind', '--untracked-files=all', files ? '--ignore-submodules=none' : '--ignore-submodules=dirty')).split('\0')
  const status: GitStatus = { root, changed: 0 }
  const seen = files && new Map<string, GitFile>()
  for (let i = 0; i < records.length; i++) {
    const entry = records[i]
    if (entry.startsWith('# branch.oid ')) {
      const oid = entry.slice('# branch.oid '.length)
      if (hashPattern.test(oid)) status.head = oid
    } else if (entry.startsWith('# branch.head ')) {
      const name = entry.slice('# branch.head '.length)
      if (name !== '(detached)') status.branch = name
    } else if (paths && entry.startsWith('# branch.ab ')) {
      const ahead = /^# branch.ab \+(\d+) /.exec(entry)
      if (ahead) status.ahead = Number(ahead[1])
    } else if (/^[12u?] /.test(entry)) {
      const from = entry[0] === '2' ? records[++i] : undefined
      if (paths || files) {
        const fields = entry[0] === '?' ? 1 : entry[0] === '1' ? 8 : entry[0] === '2' ? 9 : 10
        const path = entry.split(' ').slice(fields).join(' ')
        paths?.add(path)
        if (files && seen) {
          // A cached removal plus its untracked replacement can arrive as two records.
          const old = seen.get(path)
          const file: GitFile = old ?? { path, index: '.', working: '.' }
          if (entry[0] === '?') file.working = '?'
          else {
            file.index = entry[2]
            if (entry[3] !== '.') file.working = entry[3]
            if (entry[0] === 'u') file.conflict = true
            if (from) file.from = from
          }
          if (old) continue
          seen.set(path, file)
          files.push(file)
        }
      }
      status.changed++
    }
  }
  return status
}

const opaque = (value: string) => createHash('sha256').update(value).digest('hex')

export async function repositoryIdentity(directory: string) {
  const root = await realpath(await rootOf(directory))
  const common = await realpath((await git(root,'rev-parse','--path-format=absolute','--git-common-dir')).replace(/\n$/, ''))
  const repoId = opaque(common)
  const repository = basename(basename(common) === '.git' ? dirname(common) : common)
  return { root, repoId, repository, worktreeId: opaque(repoId + '\0' + root) }
}

export async function readCommit(directories: string[], worktreeId: string, sha: string) {
  if (typeof sha !== 'string' || !hashPattern.test(sha) || typeof worktreeId !== 'string' || !hashPattern.test(worktreeId)) {
    throw new Error('Expected a worktree ID and full commit SHA')
  }
  for (const directory of new Set(directories)) {
    const identity = await repositoryIdentity(directory).catch(() => undefined)
    if (identity?.worktreeId !== worktreeId) continue
    const { root, repoId, repository } = identity
    try {
      if ((await git(root, 'cat-file', '-t', sha)).trim() !== 'commit') break
      const [full, time, title] = (await git(root, 'show', '--no-patch', '--no-show-signature', '--format=%H%x00%ct%x00%s', sha, '--')).split('\0')
      if (full !== sha || !Number.isSafeInteger(Number(time))) break
      return { repoId, repository, sha, time: Number(time) * 1000, title: brief(title, 180) || '제목 없음' }
    } catch { break }
  }
  throw new Error('Expected a commit in a verified worktree')
}
