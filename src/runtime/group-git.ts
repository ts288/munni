import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Plan, PlanGroup } from '../shared/plan'

type Action = 'prepare' | 'merge' | 'publish' | 'cleanup' | 'status' | 'integrate'
type Tree = { worktree: string; branch: string }
type CheckoutStatus = { dirty?: boolean; operation?: string }
type Result = Tree & {
  agents: Record<string, Tree>
  workspace: Tree & CheckoutStatus & { head?: string }
  workers?: Record<string, CheckoutStatus & { head: string; merged: boolean; removed: boolean }>
  prepared?: boolean
  changed?: boolean
  integrated?: boolean
  merged?: boolean
  head?: string
  dirty?: boolean
  operation?: string
  removed?: string[]
  prUrl?: string
  base: string
}
type State = { head: string; start: string; gitDir: string; dirty: boolean; operation?: string }

const run = promisify(execFile)
const key = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 20)

async function command(cwd: string, file: 'git' | 'gh', args: string[]) {
  const remote = file === 'gh' || args[0] === 'push'
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_') && k !== 'GH_REPO'))
  const { stdout } = await run(file, file === 'git' ? [
    '--no-pager', '--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', ...args,
  ] : args, {
    cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 120000,
    env: { ...env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GIT_NO_LAZY_FETCH: '1',
      ...(!remote && { GIT_ALLOW_PROTOCOL: '' }) },
  })
  return stdout.replace(/\n$/, '')
}

function git(cwd: string, ...args: string[]) {
  return command(cwd, 'git', args)
}

async function ancestor(repo: string, commit: string, head: string) {
  if (commit === head) return true
  try { await git(repo, 'merge-base', '--is-ancestor', commit, head) }
  catch (error) {
    if ((error as { code?: number }).code === 1) return false
    throw error
  }
  return true
}

function absolute(path: string | undefined, field: string) {
  if (!path || !isAbsolute(path) || /[\0\r\n]/.test(path)) throw new Error(field + ' 절대경로가 필요합니다.')
  return resolve(path)
}

// Resolve existing parent links (e.g. /tmp on macOS), never a replacement at the checkout itself.
function targetPath(path: string): string {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('워크트리 경로가 심볼릭 링크입니다. ' + path)
  let parent = dirname(path)
  while (!existsSync(parent)) parent = dirname(parent)
  return resolve(realpathSync(parent), relative(parent, path))
}

async function inspect(tree: Tree, common: string, owner: string, includeIgnored: boolean): Promise<State> {
  const { worktree, branch } = tree
  const [root, shared, gitDir, ref] = (await git(worktree, 'rev-parse', '--show-toplevel',
    '--path-format=absolute', '--git-common-dir', '--absolute-git-dir', '--symbolic-full-name', 'HEAD')).split('\n')
  if (root !== worktree || shared !== common || dirname(gitDir) !== join(common, 'worktrees') ||
      realpathSync(join(worktree, '.git')) !== resolve(gitDir, readFileSync(join(gitDir, 'gitdir'), 'utf8').trimEnd())) {
    throw new Error('예상과 다른 워크트리 경로 또는 저장소입니다. ' + worktree)
  }
  if (ref !== 'refs/heads/' + branch) throw new Error(`예상 브랜치 ${branch} 를 확인하세요. ${worktree}`)
  const marker = join(gitDir, 'munni-group.json')
  const record = existsSync(marker) && JSON.parse(readFileSync(marker, 'utf8'))
  if (record?.owner !== owner || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(record.start)) {
    throw new Error('Munni 가 소유한 워크트리가 아닙니다. ' + worktree)
  }
  const head = await git(worktree, 'rev-parse', '--verify', 'HEAD')
  if (!await ancestor(worktree, record.start, head)) throw new Error('시작 커밋과 다른 이력입니다. ' + worktree)
  const operation = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']
    .find(name => existsSync(join(gitDir, name)))
  const dirty = !!await git(worktree, 'status', '--porcelain=v1', '-z', '--untracked-files=all',
    '--ignore-submodules=none', ...(includeIgnored ? ['--ignored'] : []))
  return { head, start: record.start, gitDir, dirty, operation }
}

function requireClean(tree: Tree, state: State) {
  if (state.operation === 'MERGE_HEAD') throw unfinished(tree)
  if (state.operation || state.dirty) throw new Error('진행 중인 작업이나 커밋하지 않은 변경이 있습니다. ' + tree.worktree)
}

function unfinished(tree: Tree) {
  return new Error(`${tree.worktree} (${tree.branch}) 병합이 중단되었습니다. 충돌을 해결하고 git add 후 git merge --continue 로 완료하거나 git merge --abort 로 취소한 뒤 다시 실행하세요.`)
}

async function merge(tree: Tree, state: State, source: Tree, commit: string) {
  if (await ancestor(tree.worktree, commit, state.head)) return
  try {
    await git(tree.worktree, 'merge', '--no-ff', '--no-edit', '--no-autostash', '--no-overwrite-ignore',
      '-m', `[CHORE] ${source.branch} 브랜치 병합`, commit)
  } catch (error) {
    if (existsSync(join(state.gitDir, 'MERGE_HEAD'))) throw unfinished(tree)
    throw error
  }
  state.head = await git(tree.worktree, 'rev-parse', '--verify', 'HEAD')
  if (!await ancestor(tree.worktree, commit, state.head)) throw unfinished(tree)
}

async function publish(plan: Plan, group: PlanGroup, pr: Tree, base: string, head: string) {
  const { worktree, branch } = pr
  const review = group.prId ? plan.prs.find(item => item.id === group.prId) : undefined
  if (group.prId && !review) throw new Error('계획에 PR 이 없습니다. ' + group.prId)
  const title = review?.title ?? group.title
  const body = review ? [review.purpose, review.scope].join('\n\n') : group.summary ?? group.title
  // gh's default repository can be an upstream remote instead of the push destination.
  const origin = await git(worktree, 'remote', 'get-url', '--push', '--all', 'origin')
  const match = /^(?:https:\/\/|ssh:\/\/git@|git@)([\w.-]+)[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(origin)
  if (!match) throw new Error('origin 에 GitHub HTTPS 또는 SSH 푸시 주소 하나가 필요합니다.')
  const gh = (...args: string[]) => command(worktree, 'gh', ['pr', ...args, '--repo', match[1] + '/' + match[2]])
  const open: { url: string; isCrossRepository: boolean; headRefName: string }[] =
    JSON.parse(await gh('list', '--state', 'open', '--head', branch, '--json', 'url,isCrossRepository,headRefName'))
  const existing = open.filter(item => !item.isCrossRepository && item.headRefName === branch)
  if (existing.length > 1) throw new Error('동일한 브랜치의 열린 PR 이 여러 개입니다. ' + branch)
  await git(worktree, 'push', '--no-follow-tags', '--recurse-submodules=no', 'origin', head + ':refs/heads/' + branch)
  const fields = ['--base', base, '--title', title, '--body', body]
  if (existing.length) {
    await gh('edit', existing[0].url, ...fields)
    return existing[0].url
  }
  return gh('create', '--draft', '--head', branch, ...fields)
}

export class IntegrationPending extends Error {}

export async function requireIntegrated(plan: Plan, group: PlanGroup) {
  const state = await groupGit(plan, group, 'status')
  if (!state.prepared || !state.integrated || !state.merged || state.dirty || state.operation ||
      state.workspace.dirty || state.workspace.operation ||
      Object.values(state.workers ?? {}).some(w => w.dirty || w.operation)) {
    throw new IntegrationPending('최종 worktree에 검증한 변경을 모두 통합해 주세요. ' + group.title)
  }
}

// Keep checkout ownership, branch and path checks identical at setup and launch.
function targets(plan: Plan, group: PlanGroup) {
  const path = targetPath(absolute(group.worktree, 'worktree'))
  const { branch, base, phaseIds, mergePhaseId } = group
  if (!base || !branch || base === branch || [base, branch].some(name => name.startsWith('-') || name === 'HEAD')) {
    throw new Error('서로 다른 base 와 branch 브랜치 이름이 필요합니다.')
  }
  const ids = phaseIds.filter(id => id !== mergePhaseId)
  if (!ids.length || new Set(phaseIds).size !== phaseIds.length || (mergePhaseId && !phaseIds.includes(mergePhaseId))) {
    throw new Error('그룹 구현 단계와 병합 단계를 확인하세요.')
  }
  const groupKey = key(plan.id, group.id, path)
  const workspace = { worktree: path, branch: 'munni/integration-' + key(path) }
  if (base === workspace.branch || branch === workspace.branch) {
    throw new Error('최종 통합 브랜치는 그룹 PR 에 사용할 수 없습니다.')
  }
  const pr = { worktree: path + '-pr-' + groupKey, branch }
  const workers = ids.length === 1 ? [] : ids.map(id => {
    const hash = key(groupKey, id)
    return { id, tree: { worktree: path + '-worker-' + hash, branch: 'munni/worker-' + hash } }
  })
  const agents = Object.fromEntries(phaseIds.map(id => [id, workers.find(w => w.id === id)?.tree ?? pr]))
  const result = { ...pr, agents, workspace, base }
  const owner = (tree: Tree) => tree === workspace ? key(plan.id, path, workspace.branch) :
    key(groupKey, base, branch, tree.worktree, tree.branch)

  return { path, branch, base, owner, workspace, pr, workers, result }
}

export function assignedWorktree(plan: Plan, group: PlanGroup, phaseId: string) {
  return targets(plan, group).result.agents[phaseId]?.worktree
}

export function workerDirectory(plan: Plan, group: PlanGroup, phaseId: string, cwd: string | null) {
  const { result, owner } = targets(plan, group)
  const tree = result.agents[phaseId]
  if (!tree || !cwd || cwd !== tree.worktree || !existsSync(cwd) || realpathSync(cwd) !== cwd) {
    throw new Error('먼저 현재 작업에 대해 munni plan git prepare를 실행하세요.')
  }
  const gitDir = readFileSync(join(cwd, '.git'), 'utf8').trimEnd()
  if (!gitDir.startsWith('gitdir: ')) throw new Error('Git worktree를 확인해 주세요.')
  const data = resolve(cwd, gitDir.slice(8))
  const marker = JSON.parse(readFileSync(join(data, 'munni-group.json'), 'utf8'))
  if (marker.owner !== owner(tree) || readFileSync(join(data, 'HEAD'), 'utf8').trimEnd() !== 'ref: refs/heads/' + tree.branch) {
    throw new Error('배정된 worktree 또는 브랜치가 변경됐어요. ' + tree.branch)
  }
  return cwd
}

export async function groupGit(plan: Plan, group: PlanGroup, action: Action): Promise<Result> {
  const repo = realpathSync(absolute(group.repository, 'repository'))
  const { path, branch, base, owner, workspace, pr, workers, result } = targets(plan, group)
  const [root, common] = (await git(repo, 'rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir')).split('\n')
  if (root !== repo || path === repo || path === common || path.startsWith(common + '/')) {
    throw new Error('저장소 루트와 별도의 워크트리 경로가 필요합니다.')
  }
  for (const name of [base, branch]) await git(repo, 'check-ref-format', 'refs/heads/' + name)
  const tip = (name: string) => git(repo, 'rev-parse', '--verify', 'refs/heads/' + name + '^{commit}')
  const baseHead = await tip(base)
  const preparing = action === 'prepare'
  const status = action === 'status'

  async function checkout(tree: Tree, start: string, restore = false) {
    const { worktree, branch } = tree
    if (!lstatSync(worktree, { throwIfNoEntry: false })) {
      if (!preparing) throw new Error('워크트리를 먼저 준비하세요. ' + worktree)
      if (restore) await git(repo, 'worktree', 'add', '--', worktree, branch)
      else await git(repo, 'worktree', 'add', '--no-track', '-b', branch, '--', worktree, start)
      const gitDir = await git(worktree, 'rev-parse', '--absolute-git-dir')
      writeFileSync(join(gitDir, 'munni-group.json'), JSON.stringify({ owner: owner(tree), start }), { flag: 'wx' })
    }
    return inspect(tree, common, owner(tree), action === 'cleanup' && tree !== pr && tree !== workspace)
  }

  if (!lstatSync(pr.worktree, { throwIfNoEntry: false })) {
    if (status) return { ...result, prepared: false }
    if (preparing && await git(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads/' + branch)) {
      throw new Error('이미 존재하는 PR 브랜치를 사용할 수 없습니다. ' + branch)
    }
  }
  // A stacked PR can start on another group's branch. Never seed the shared tree with that PR.
  let initial = base
  const seen = new Set([branch])
  for (;;) {
    const parent = plan.groups?.find(g => g.repository === group.repository && g.branch === initial)
    if (!parent?.base) break
    if (seen.has(initial)) throw new Error('그룹 base 브랜치가 순환합니다.')
    seen.add(initial)
    initial = parent.base
  }
  const shared = await checkout(workspace, initial === base ? baseHead : await tip(initial))
  const current = await checkout(pr, baseHead)
  const states = []
  for (const { id, tree } of workers) {
    // Keep the branch after cleanup. Only a recorded, unchanged tip can stand in for a removed checkout.
    const marker = join(current.gitDir, 'munni-clean-' + key(id))
    const removed = !lstatSync(tree.worktree, { throwIfNoEntry: false }) && existsSync(marker)
    if (removed) {
      const head = readFileSync(marker, 'utf8')
      if (head !== await tip(tree.branch) || !await ancestor(repo, head, current.head)) {
        throw new Error('정리한 작업 브랜치의 이력이 변경되었습니다. ' + tree.branch)
      }
      if (!preparing) {
        states.push({ id, tree, marker, head, merged: true, state: undefined })
        continue
      }
    }
    const state = await checkout(tree, current.start, removed)
    if (removed) unlinkSync(marker)
    states.push({ id, tree, marker, head: state.head, merged: await ancestor(repo, state.head, current.head), state })
  }
  if (preparing) return result
  if (status) {
    return { ...result, prepared: true, head: current.head, dirty: current.dirty, operation: current.operation,
      merged: current.head !== current.start && states.every(w => w.merged),
      integrated: current.head !== current.start && await ancestor(repo, current.head, shared.head),
      workspace: { ...workspace, head: shared.head, dirty: shared.dirty, operation: shared.operation },
      workers: Object.fromEntries(states.map(w => [w.id, { head: w.head, merged: w.merged,
        removed: !w.state, dirty: w.state?.dirty, operation: w.state?.operation }])) }
  }
  requireClean(pr, current)
  for (const w of states) if (w.state) requireClean(w.tree, w.state)
  if (action === 'merge') {
    const before = current.head
    for (const w of states) if (!w.merged) await merge(pr, current, w.tree, w.head)
    return { ...result, head: current.head, merged: current.head !== current.start, changed: before !== current.head }
  }
  if (states.some(w => !w.merged)) throw new Error('먼저 모든 작업 브랜치를 그룹 PR 브랜치에 병합하세요.')
  if (action === 'cleanup') {
    const removed = []
    for (const { id, tree, state, marker } of states) {
      if (!state || current.head === current.start) continue
      await git(repo, 'worktree', 'remove', '--', tree.worktree)
      writeFileSync(marker, state.head, { flag: 'wx' })
      removed.push(id)
    }
    return { ...result, removed }
  }
  if (current.head === current.start) throw new Error('그룹 PR 브랜치에 새 커밋이 없습니다.')
  if (action === 'integrate') {
    requireClean(workspace, shared)
    if (initial !== base && !await ancestor(repo, current.start, shared.head)) {
      throw new Error('선행 그룹을 먼저 통합하세요. ' + base)
    }
    const before = shared.head
    await merge(workspace, shared, pr, current.head)
    return { ...result, head: current.head, integrated: true, changed: before !== shared.head, workspace: { ...workspace, head: shared.head } }
  }
  if (action === 'publish') return { ...result, head: current.head, prUrl: await publish(plan, group, pr, base, current.head) }
  throw new Error('지원하지 않는 그룹 Git 작업입니다.')
}

// Read-only discovery uses the same derived paths and ownership tokens as prepare.
export function managedLocations(plan: Plan, group: PlanGroup) {
  const { workspace, pr, workers, owner } = targets(plan, group)
  return [
    { tree: workspace, role: 'integration' as const },
    { tree: pr, role: 'pr' as const },
    ...workers.map(({tree}) => ({ tree, role: 'worker' as const })),
  ].filter(({tree}) => existsSync(tree.worktree)).map(({tree,role}) => ({
    source: 'plan' as const, directory: tree.worktree, role, expected: tree.branch, owner: owner(tree),
    repository: group.repository, prBranch: pr.branch,
  }))
}
