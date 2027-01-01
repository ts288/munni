import { readFile, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { git, hashPattern, repositoryIdentity } from '../runtime/git-status'
import { brief } from '../shared/requests'
import type { Comparison, PendingCommit, PendingKind, WorkspaceTree } from '../shared/git'
import type { Location } from './workspace-git'

async function ancestor(root: string, older: string, newer: string) {
  try {
    await git(root, 'merge-base', '--is-ancestor', older, newer)
    return true
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false
    throw error
  }
}

async function managedStart(tree: WorkspaceTree, location: Location) {
  if (!location.owner || !location.repository || location.expected !== tree.branch) return
  const root = tree.directory
  const data = (await git(root, 'rev-parse', '--absolute-git-dir')).trimEnd()
  const common = (await git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir')).trimEnd()
  if (
    dirname(data) !== join(common, 'worktrees') ||
    (await realpath(join(root, '.git'))) !==
      (await realpath((await readFile(join(data, 'gitdir'), 'utf8')).trimEnd())) ||
    (await repositoryIdentity(location.repository)).repoId !== (await repositoryIdentity(root)).repoId
  )
    return
  const marker = JSON.parse(await readFile(join(data, 'munni-group.json'), 'utf8'))
  if (marker.owner === location.owner && hashPattern.test(marker.start)) return marker.start as string
}

async function config(root: string, key: string) {
  try {
    return (await git(root, 'config', '--get-all', key)).trimEnd().split('\n')
  } catch (error) {
    if ((error as { code?: number }).code === 1) return []
    throw error
  }
}

export interface Destination {
  remote: string
  branch: string
  url: string
  tracking?: string
}

// Map only explicit or unambiguous push settings. An upstream may refer to
// an entirely different repository in a triangular workflow.
async function destination(root: string, branch: string, managed: boolean): Promise<Destination | undefined> {
  let remote = 'origin'
  let target = 'refs/heads/' + branch
  if (!managed) {
    const format = '%(push:remotename)%00%(push:remoteref)%00%(upstream:remotename)%00%(upstream:remoteref)'
    const [push, ref, upstream, merge] = (await git(root, 'for-each-ref', '--format=' + format, target))
      .trimEnd()
      .split('\0')
    // Git may resolve @{push} while leaving the remotename atom empty.
    if (!push) {
      const names = (await git(root, 'remote')).trimEnd().split('\n').filter(Boolean)
      if (!names.includes('origin') && names.length !== 1) return
      remote = names.length === 1 ? names[0] : 'origin'
    } else remote = push
    if (remote === '.' || remote.startsWith('-')) return
    const specs = await config(root, 'remote.' + remote + '.push')
    if (specs.length) {
      if (specs.length !== 1 || !ref || !ref.startsWith('refs/heads/')) return
      target = ref
    } else {
      const mode = (await config(root, 'push.default')).at(-1) ?? 'simple'
      if (mode === 'upstream' || mode === 'tracking') {
        if (remote !== upstream || !merge?.startsWith('refs/heads/')) return
        target = merge
      } else if (mode === 'simple') {
        if (remote === upstream && target !== merge) return
        if (!upstream && (await config(root, 'push.autoSetupRemote')).at(-1) !== 'true') return
      } else if (mode !== 'current') return
    }
  }
  if ((await config(root, 'remote.' + remote + '.mirror')).includes('true')) return
  const urls = (await git(root, 'remote', 'get-url', '--push', '--all', remote)).trimEnd().split('\n')
  if (urls.length !== 1 || !urls[0] || urls[0].startsWith('-')) return
  const fetch = (await git(root, 'remote', 'get-url', remote)).trimEnd()
  const matches = new Set<string>()
  if (fetch === urls[0]) {
    const specs = await config(root, 'remote.' + remote + '.fetch')
    for (const spec of specs) {
      if (spec.startsWith('^')) {
        matches.clear()
        break
      }
      const [from, to] = spec.replace(/^\+/, '').split(':')
      if (!to?.startsWith('refs/remotes/')) continue
      if (from === target) matches.add(to)
      const [prefix, suffix] = from.split('*')
      if (suffix !== undefined && target.startsWith(prefix) && target.endsWith(suffix)) {
        matches.add(to.replace('*', () => target.slice(prefix.length, target.length - suffix.length)))
      }
    }
  }
  return { url: urls[0], remote, branch: target.slice(11), tracking: matches.size === 1 ? [...matches][0] : undefined }
}

export type Observation = { at: number; sha?: string; error?: string; lastSuccess?: number }
export type Lookup = (
  tree: WorkspaceTree, target: Destination, repoId: string, trackingTip?: string
) => Promise<Observation | undefined>

async function tip(root: string, ref: string) {
  const sha = (await git(root, 'rev-parse', '--verify', ref + '^{commit}')).trim()
  if (!hashPattern.test(sha)) throw new Error('Missing commit')
  return sha
}

// Every page uses immutable endpoints. Report a partial count if the safety
// limit is hit instead of replacing the result with a misleading zero.
async function range(root: string, base: string, head: string, kind: PendingKind, worktreeId: string) {
  const commits: PendingCommit[] = []
  const page = 200
  for (let offset = 0; offset < 5000; offset += page) {
    const raw = await git(
      root,
      'log',
      '--no-show-signature',
      '--no-notes',
      '--no-color',
      '-z',
      '--format=%H%x00%P%x00%ct%x00%s',
      '--skip=' + offset,
      '-n',
      String(page + 1),
      base + '..' + head,
      '--'
    )
    const fields = raw.split('\0')
    for (let i = 0; i < Math.min(page * 4, fields.length - 1); i += 4) {
      const sha = fields[i]
      if (!hashPattern.test(sha)) throw new Error('Invalid commit')
      commits.push({
        sha,
        merge: fields[i + 1].includes(' '),
        time: Number(fields[i + 2]) * 1000,
        title: brief(fields[i + 3], 180) || '제목 없음',
        targets: [{ worktreeId, kind }],
      })
    }
    if (fields.length <= page * 4 + 1) return { commits, partial: false }
  }
  return { commits, partial: true }
}

export async function compareTree(
  tree: WorkspaceTree,
  location: Location,
  repoId: string,
  lookup?: Lookup
): Promise<PendingCommit[]> {
  const { directory: root, head, branch, role, worktreeId } = tree
  const comparison: Comparison = { kind: 'unknown', source: 'local', checkedAt: Date.now() }
  tree.comparison = comparison
  const unknown = (reason: string) => {
    comparison.reason = reason
    return []
  }
  if (role === 'integration') {
    comparison.kind = 'copy'
    return []
  }
  if (!head || !branch) return unknown(head ? '분리된 HEAD' : 'HEAD를 확인할 수 없어요.')
  try {
    if ((await git(root, 'rev-parse', '--is-shallow-repository')).trim() !== 'false')
      return unknown('불완전한 Git 이력')
    const start = role && (await managedStart(tree, location))
    if (role && (!start || !(await ancestor(root, start, head)))) return unknown('관리 worktree 또는 시작점 확인 필요')
    let base: string
    let kind: PendingKind
    let destinationAtStart: Destination | undefined
    if (role === 'worker') {
      comparison.branch = location.prBranch
      base = await tip(root, 'refs/heads/' + location.prBranch)
      kind = 'integration'
    } else {
      const target = await destination(root, branch, role === 'pr')
      destinationAtStart = target
      if (!target) return unknown('push 대상을 하나로 정할 수 없어요.')
      comparison.branch = target.branch
      comparison.remote = target.remote
      const local = target.tracking ? await tip(root, target.tracking).catch(() => undefined) : undefined
      const remote = await lookup?.(tree, target, repoId, local)
      if (remote) {
        comparison.source = 'remote'
        comparison.checkedAt = remote.at
        comparison.lastSuccess = remote.lastSuccess
        if (remote.error) return unknown(remote.error)
        if (!remote.sha) {
          if (!start || role !== 'pr') return unknown('원격 브랜치 없음 · 검증된 시작점 없음')
          base = start
          kind = 'first'
        } else {
          if (!hashPattern.test(remote.sha) || (await tip(root, remote.sha).catch(() => '')) !== remote.sha) {
            return unknown('원격 커밋이 로컬에 없어요. Git 동기화 후 다시 확인하세요.')
          }
          base = remote.sha
          kind = 'pending'
        }
      } else {
        if (!target.tracking) return unknown('원격 확인 필요 · push 주소 또는 추적 설정 확인')
        if (!local) return unknown('원격 확인 필요 · 로컬 추적 참조 없음')
        base = local
        kind = 'pending'
      }
    }
    const result = await range(root, base, head, kind, worktreeId)
    if (result.commits.length && !(await ancestor(root, base, head))) comparison.diverged = true
    const actualHead = (await git(root, 'rev-parse', '--verify', 'HEAD')).trim()
    const actualBranch = (await git(root, 'symbolic-ref', '--quiet', 'HEAD')).trim()
    if (actualHead !== head || actualBranch !== 'refs/heads/' + branch)
      return unknown('조회 중 브랜치 또는 HEAD 변경 · 다시 확인하세요.')
    if (
      destinationAtStart &&
      JSON.stringify(destinationAtStart) !== JSON.stringify(await destination(root, branch, role === 'pr'))
    ) {
      return unknown('조회 중 push 대상 변경 · 다시 확인하세요.')
    }
    Object.assign(comparison, { kind, base, partial: result.partial })
    return result.commits
  } catch {
    return unknown('대상 또는 이력을 확인하지 못했어요.')
  }
}
