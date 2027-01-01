import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import type { Worktrees } from './git'
import { basename } from 'node:path'
import { realpath } from 'node:fs/promises'
import { compareTree, type Destination, type Observation, type Lookup } from './git-target'
import { git, hashPattern, repositoryIdentity, statusOf } from '../runtime/git-status'
import type { WorkspaceStatus, PendingCommit, GitFile, GitView, RepositoryStatus, WorkspaceTree } from '../shared/git'

export interface Location {
  directory: string
  source: GitView['source']
  role?: WorkspaceTree['role']
  expected?: string
  repository?: string
  owner?: string
  prBranch?: string
}

async function parallel<T>(items: T[], work: (item: T) => Promise<void>) {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(items.length, 4) }, async () => {
      while (next < items.length) await work(items[next++])
    })
  )
}

export async function workspaceFiles(locations: Location[]) {
  const errors: string[] = []
  const repos = new Map<string, RepositoryStatus>()
  const targets = new Map<string, Location>()
  const roots = new Map<string, Awaited<ReturnType<typeof repositoryIdentity>>>()
  const byPath = new Map<string, Location>()
  for (const location of locations) {
    const old = byPath.get(location.directory)
    if (!old || location.role || (!old.role && location.source === 'manual')) byPath.set(location.directory, location)
  }
  await parallel([...byPath.values()], async location => {
    try {
      const root = await repositoryIdentity(location.directory)
      if (
        (location.source === 'manual' || location.source === 'plan') &&
        root.root !== (await realpath(location.directory))
      ) {
        throw new Error('Worktree changed')
      }
      if (!targets.has(root.worktreeId) || location.role) targets.set(root.worktreeId, location)
      roots.set(root.worktreeId, root)
    } catch (error) {
      if (!['terminal', 'agent', 'task'].includes(location.source) || !String(error).includes('not a git repository')) {
        errors.push(basename(location.directory) + ' · Git 위치 확인 실패')
      }
    }
  })
  await parallel([...roots.values()], async ({ root, repoId, worktreeId, repository }) => {
    const { source, role } = targets.get(worktreeId)!
    const repo: RepositoryStatus = repos.get(repoId) ?? { repoId, repository, trees: [], commits: [] }
    repos.set(repoId, repo)
    const files: GitFile[] = []
    const tree: WorkspaceTree = { worktreeId, directory: root, source, role, files }
    repo.trees.push(tree)
    try {
      const { head, branch } = await statusOf(root, undefined, files)
      Object.assign(tree, { head, branch })
    } catch {
      tree.fileError = '파일 상태를 읽지 못했어요.'
    }
  })
  return { repositories: [...repos.values()], targets, errors }
}

export async function workspaceStatus(locations: Location[], lookup?: Lookup) {
  const { repositories, targets, errors } = await workspaceFiles(locations)
  const trees = repositories.flatMap(repo => repo.trees.map(tree => ({ tree, repoId: repo.repoId })))
  const changes = new Map<string, PendingCommit[]>()
  await parallel(trees, async ({ tree, repoId }) => {
    changes.set(tree.worktreeId, await compareTree(tree, targets.get(tree.worktreeId)!, repoId, lookup))
  })
  for (const repo of repositories) {
    const rows = new Map<string, PendingCommit>()
    repo.trees.sort((a, b) => a.directory.localeCompare(b.directory))
    for (const tree of repo.trees)
      for (const commit of changes.get(tree.worktreeId) ?? []) {
        const previous = rows.get(commit.sha)
        if (previous) previous.targets.push(...commit.targets)
        else rows.set(commit.sha, commit)
      }
    repo.commits = [...rows.values()].sort((a, b) => b.time - a.time || a.sha.localeCompare(b.sha))
  }
  return { repositories, errors, checkedAt: Date.now() }
}

const run = promisify(execFile)
async function observe(root: string, target: Destination): Promise<Observation> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const ref = 'refs/heads/' + target.branch
  // No fetch, ref update or interactive credential prompt. Never propagate
  // command text or stderr, which can contain credentials in the push URL.
  const { stdout } = await run(
    'git',
    [
      '--no-optional-locks',
      '-c',
      'credential.interactive=false',
      'ls-remote',
      '--refs',
      '--heads',
      '--',
      target.url,
      ref,
    ],
    {
      cwd: root,
      timeout: 8000,
      maxBuffer: 128 * 1024,
      encoding: 'utf8',
      env: {
        ...env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: 'https:http:ssh:git:file',
        GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=5',
        GCM_INTERACTIVE: 'Never',
      },
    }
  )
  const rows = stdout
    .trimEnd()
    .split('\n')
    .map(line => line.split('\t'))
    .filter(([, name]) => name === ref)
  if (!stdout) return { at: Date.now() }
  if (rows.length !== 1 || !hashPattern.test(rows[0][0])) throw new Error('Invalid remote response')
  return { at: Date.now(), sha: rows[0][0] }
}

export class WorkspaceGit {
  private latest = new Map<string, WorkspaceStatus>()
  private observations = new Map<string, Observation & { trackingTip?: string }>()
  private queues = new Map<string, Promise<WorkspaceStatus>>()
  private loading = new Map<string, Promise<WorkspaceStatus>>()
  constructor(private worktrees: Pick<Worktrees, 'locations'>) {}

  async read(tabId: string, remoteRepoId?: string) {
    if (
      typeof tabId !== 'string' ||
      (remoteRepoId !== undefined && (typeof remoteRepoId !== 'string' || !hashPattern.test(remoteRepoId)))
    )
      throw new Error('Invalid Git target')
    const key = JSON.stringify([tabId, remoteRepoId])
    const pending = this.loading.get(key)
    if (pending && (remoteRepoId || this.queues.get(tabId) === pending)) return pending
    // A focus-triggered local read must not overtake an explicit remote check.
    const previous = this.queues.get(tabId)
    const next = (
      previous
        ? previous.catch(() => undefined).then(() => this.load(tabId, remoteRepoId))
        : this.load(tabId, remoteRepoId)
    ).finally(() => {
      if (this.loading.get(key) === next) this.loading.delete(key)
      if (this.queues.get(tabId) === next) this.queues.delete(tabId)
    })
    this.queues.set(tabId, next)
    this.loading.set(key, next)
    return next
  }

  async inclusion(tabId: string, repoId: string, sha: string) {
    const repo = this.latest.get(tabId)?.repositories.find(r => r.repoId === repoId)
    if (!repo || !hashPattern.test(sha)) return []
    const results: { worktreeId: string; included: boolean }[] = []
    await parallel(repo.trees, async tree => {
      const c = tree.comparison
      if (c?.kind !== 'pending' || !c.base) return
      try {
        const current = await repositoryIdentity(tree.directory)
        if (
          current.worktreeId !== tree.worktreeId ||
          (await git(tree.directory, 'cat-file', '-t', sha)).trim() !== 'commit'
        )
          return
        await git(tree.directory, 'merge-base', '--is-ancestor', sha, c.base)
        results.push({ worktreeId: tree.worktreeId, included: true })
      } catch (e) {
        if ((e as { code?: number }).code === 1) results.push({ worktreeId: tree.worktreeId, included: false })
      }
    })
    return results
  }

  private async load(tabId: string, remoteRepoId?: string): Promise<WorkspaceStatus> {
    const { locations, errors } = await this.worktrees.locations(tabId)
    const result = await workspaceStatus(locations, async (tree, target, repoId, trackingTip) => {
      const key = createHash('sha256')
        .update(JSON.stringify([tabId, tree.worktreeId, tree.branch, target]))
        .digest('hex')
      const cached = this.observations.get(key)
      if (remoteRepoId !== repoId) {
        // A later push or fetch updates the tracking ref without an explicit
        // remote check. Never let an older local tip undo a newer observation.
        if (!cached || !trackingTip || cached.trackingTip === trackingTip || cached.sha === trackingTip) return cached
        if (cached.sha) {
          try {
            await git(tree.directory, 'merge-base', '--is-ancestor', cached.sha, trackingTip)
          } catch {
            return cached
          }
        }
        this.observations.delete(key)
        return undefined
      }
      let observation: Observation
      const lastSuccess = cached?.error ? cached.lastSuccess : cached?.at
      try {
        observation = { ...(await observe(tree.directory, target)), lastSuccess }
      } catch {
        observation = { error: '원격 확인 실패', at: Date.now(), lastSuccess }
      }
      this.observations.set(key, { ...observation, trackingTip })
      return observation
    })
    if (remoteRepoId && !result.repositories.some(repo => repo.repoId === remoteRepoId)) {
      result.errors.push('선택한 저장소가 더 이상 연결되어 있지 않아요.')
    }
    const status = { ...result, tabId, errors: [...errors, ...result.errors] }
    this.latest.set(tabId, status)
    return status
  }
}
