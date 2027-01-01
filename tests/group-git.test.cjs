const test = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { groupGit } = require('../dist/runtime/runtime/group-git')

function git(cwd, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function head(tree) {
  return git(tree.worktree, 'rev-parse', 'HEAD')
}

// Construct test history only inside the disposable repository.
function change(tree, file, text) {
  const { worktree } = tree
  writeFileSync(join(worktree, file), text)
  git(worktree, 'add', '--', file)
  const parent = git(worktree, 'branch', '--list')
  const hash = git(worktree, 'commit-tree', git(worktree, 'write-tree'), '-m', '[FEAT] 테스트 파일 추가', ...(parent ? ['-p', 'HEAD'] : []))
  git(worktree, 'update-ref', 'HEAD', hash)
  return hash
}

function fixture(t, single = false) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'munni group-')))
  const oldEnv = process.env
  process.env = { ...oldEnv, HOME: dir, XDG_CONFIG_HOME: dir }
  t.after(() => {
    process.env = oldEnv
    rmSync(dir, { recursive: true, force: true })
  })
  const repository = join(dir, 'my repo')
  mkdirSync(repository)
  git(repository, 'init', '-q', '-b', 'main')
  git(repository, 'config', 'user.name', 'Munni Test')
  git(repository, 'config', 'user.email', 'test@example.com')
  git(repository, 'config', 'core.editor', 'true')
  const start = change({ worktree: repository }, 'base', 'start')
  const group = { id: 'g', title: '[FEAT] 기능 추가', repository, worktree: join(dir, 'integration tree'),
    base: 'main', branch: 'feature/group-a', phaseIds: single ? ['a'] : ['a', 'b', 'merge'],
    mergePhaseId: single ? undefined : 'merge' }
  const plan = { id: 'p', groups: [group], prs: [] }
  return { dir, repository, start, group, plan, run: (action, item = group) => groupGit(plan, item, action) }
}

test('single phase uses the PR checkout and only integrate changes the shared tree', async t => {
  const { run, group, repository, start } = fixture(t, true)
  assert.equal((await run('status')).prepared, false)
  const pr = await run('prepare')
  assert.deepEqual(pr.agents.a, { worktree: pr.worktree, branch: group.branch })
  assert.equal(pr.workspace.worktree, group.worktree)
  assert.notEqual(pr.worktree, group.worktree)
  assert.deepEqual(await run('prepare'), pr)
  await assert.rejects(run('integrate'), /커밋/)
  const a = change(pr, 'a', 'one')
  assert.equal((await run('merge')).head, a)
  assert.equal(head(pr.workspace), start)
  const integrated = await run('integrate')
  assert.equal(integrated.workspace.head, head(pr.workspace))
  assert.equal((await run('integrate')).workspace.head, integrated.workspace.head)
  assert.equal((await run('status')).integrated, true)
  assert.deepEqual((await run('cleanup')).removed, [])
  assert.equal(head(pr), a)
  assert.equal(git(repository, 'rev-parse', 'HEAD'), start)
})

test('isolated workers merge in order and cleanup only removes merged worker checkouts', async t => {
  const { run, start, repository } = fixture(t)
  const pr = await run('prepare')
  const { a, b, merge } = pr.agents
  assert.deepEqual(merge, { worktree: pr.worktree, branch: pr.branch })
  assert.equal(new Set([a, b, merge, pr.workspace].map(w => w.worktree)).size, 4)
  assert.equal((await run('status')).integrated, false)
  assert.deepEqual((await run('cleanup')).removed, [])
  const first = change(a, 'a', 'first')
  const second = change(b, 'b', 'second')
  for (const action of ['integrate', 'publish', 'cleanup']) await assert.rejects(run(action), /병합/)
  const merged = await run('merge')
  assert.equal(git(repository, 'rev-parse', merged.head + '^2'), second)
  assert.equal(git(repository, 'rev-parse', merged.head + '^1^2'), first)
  assert.equal((await run('merge')).head, merged.head)
  assert.equal(head(pr.workspace), start)
  assert.equal((await run('status')).merged, true)
  writeFileSync(join(b.worktree, 'local'), 'keep')
  await assert.rejects(run('cleanup'), /변경/)
  assert.ok(existsSync(a.worktree))
  writeFileSync(join(repository, '.git', 'info', 'exclude'), 'local\n')
  await assert.rejects(run('cleanup'), /변경/)
  assert.equal(readFileSync(join(b.worktree, 'local'), 'utf8'), 'keep')
  rmSync(join(b.worktree, 'local'))
  assert.deepEqual((await run('cleanup')).removed, ['a', 'b'])
  assert.deepEqual((await run('cleanup')).removed, [])
  assert.equal(existsSync(a.worktree) || existsSync(b.worktree), false)
  assert.equal((await run('status')).workers.b.removed, true)
  assert.equal((await run('integrate')).integrated, true)
  assert.equal(head(pr), merged.head)
  assert.equal(head((await run('prepare')).agents.a), first)
  git(repository, 'worktree', 'move', a.worktree, a.worktree + '-moved')
  await assert.rejects(run('cleanup'), /워크트리/)
  assert.ok(existsSync(b.worktree))
})

test('conflicts leave MERGE_HEAD for manual resolution and merge resumes without duplicates', async t => {
  const { run, start } = fixture(t)
  const pr = await run('prepare')
  const first = change(pr.agents.a, 'base', 'A')
  const second = change(pr.agents.b, 'base', 'B')
  await assert.rejects(run('merge'), /git merge --continue/)
  assert.equal(head(pr.agents.a), first)
  assert.equal(git(pr.worktree, 'rev-parse', 'MERGE_HEAD'), second)
  assert.equal((await run('status')).operation, 'MERGE_HEAD')
  await assert.rejects(run('merge'), /git merge --continue/)
  writeFileSync(join(pr.worktree, 'base'), 'both')
  git(pr.worktree, 'add', 'base')
  git(pr.worktree, 'merge', '--continue')
  const resolved = head(pr)
  assert.equal((await run('merge')).head, resolved)
  assert.equal(head(pr.workspace), start)
  assert.equal(readFileSync(join(pr.worktree, 'base'), 'utf8'), 'both')
})

test('a second group shares integration but no implicit changes, and stacked branches use their explicit base', async t => {
  const { run, group, plan, start } = fixture(t, true)
  const other = { ...group, id: 'other', branch: 'feature/b', phaseIds: ['b'] }
  const stacked = { ...other, id: 'stacked', branch: 'feature/c', base: group.branch, phaseIds: ['c'] }
  plan.groups.push(other, stacked)
  const a = await run('prepare')
  const first = change(a, 'first', 'A')
  const c = await run('prepare', stacked)
  assert.equal(head(c), first)
  change(c, 'third', 'C')
  await assert.rejects(run('integrate', stacked), /선행/)
  await run('integrate')
  const b = await run('prepare', other)
  assert.deepEqual(b.workspace, a.workspace)
  assert.equal(head(b), start)
  assert.equal(existsSync(join(b.worktree, 'first')), false)
  const second = change(b, 'second', 'B')
  await run('integrate', other)
  await run('integrate', stacked)
  assert.equal(head(a), first)
  assert.equal(head(b), second)
  assert.equal(existsSync(join(c.worktree, 'second')), false)
  for (const file of ['first', 'second', 'third']) assert.ok(existsSync(join(a.workspace.worktree, file)))
})

test('checks every worker before merging and refuses detached, dirty, moved and unowned trees', async t => {
  const { run, start, repository } = fixture(t)
  const pr = await run('prepare')
  const { a, b } = pr.agents
  change(a, 'file', 'A')
  writeFileSync(join(b.worktree, 'pending'), 'B')
  assert.equal((await run('status')).workers.b.dirty, true)
  await assert.rejects(run('merge'), /변경/)
  assert.equal(head(pr), start)
  change(b, 'pending', 'B')
  git(b.worktree, 'checkout', '-q', '--detach')
  await assert.rejects(run('merge'), /브랜치/)
  git(b.worktree, 'checkout', '-q', b.branch)
  git(pr.worktree, 'switch', '-qc', 'unrelated')
  await assert.rejects(run('merge'), /브랜치/)
  git(pr.worktree, 'switch', '-q', pr.branch)
  writeFileSync(join(pr.worktree, 'base'), 'pending')
  await assert.rejects(run('merge'), /변경/)
  writeFileSync(join(pr.worktree, 'base'), 'start')
  await run('merge')
  writeFileSync(join(pr.workspace.worktree, 'pending'), 'local')
  await assert.rejects(run('integrate'), /변경/)
  assert.equal(head(pr.workspace), start)
  const moved = b.worktree + '-moved'
  git(repository, 'worktree', 'move', b.worktree, moved)
  symlinkSync(moved, b.worktree)
  await assert.rejects(run('cleanup'), /경로/)
  assert.ok(existsSync(a.worktree))
  rmSync(b.worktree)
  git(repository, 'worktree', 'move', moved, b.worktree)
  const meta = join(git(b.worktree, 'rev-parse', '--absolute-git-dir'), 'munni-group.json')
  renameSync(meta, meta + '.bak')
  await assert.rejects(run('cleanup'), /소유/)
  assert.ok(existsSync(a.worktree) && existsSync(b.worktree))
})

test('invalid refs, repository subdirectories and existing paths are never adopted', async t => {
  const { run, repository, group, dir } = fixture(t, true)
  const subdir = join(repository, 'nested')
  mkdirSync(subdir)
  for (const update of [{ repository: subdir }, { repository: '.' }, { worktree: 'relative' },
    { worktree: repository }, { base: 'missing' }, { branch: '--orphan' }, { branch: 'foo..bar' }, { branch: 'main' }]) {
    await assert.rejects(run('prepare', { ...group, ...update }))
  }
  assert.equal(existsSync(group.worktree), false)
  const occupied = join(dir, 'occupied')
  git(repository, 'worktree', 'add', '-qb', 'user', occupied)
  await assert.rejects(run('prepare', { ...group, branch: 'user' }), /브랜치/)
  assert.equal(existsSync(group.worktree), false)
  await assert.rejects(run('prepare', { ...group, worktree: occupied }))
  assert.equal(git(occupied, 'branch', '--show-current'), 'user')
  assert.equal(git(repository, 'branch', '--list', group.branch), '')
})

test('an integration conflict stays in the shared tree and cannot contaminate another PR', async t => {
  const { run, group, plan } = fixture(t, true)
  const other = { ...group, id: 'other', branch: 'feature/b', phaseIds: ['b'] }
  plan.groups.push(other)
  const a = await run('prepare')
  const first = change(a, 'base', 'A')
  await run('integrate')
  await assert.rejects(run('prepare', { ...other, base: a.workspace.branch }), /최종 통합/)
  const b = await run('prepare', other)
  const second = change(b, 'base', 'B')
  await assert.rejects(run('integrate', other), /git merge --continue/)
  assert.equal((await run('status', other)).workspace.operation, 'MERGE_HEAD')
  assert.equal(head(a), first)
  assert.equal(head(b), second)
  const shared = b.workspace.worktree
  writeFileSync(join(shared, 'base'), 'both')
  git(shared, 'add', 'base')
  git(shared, 'merge', '--continue')
  const resolved = head(b.workspace)
  assert.equal((await run('integrate', other)).workspace.head, resolved)
  assert.equal(readFileSync(join(b.worktree, 'base'), 'utf8'), 'B')
})

test('only publish runs mock push and gh, creating a draft or editing the same PR', async t => {
  const { run, group, dir, plan, repository } = fixture(t, true)
  group.prId = 'pr'
  const title = '[FEAT] $(touch injected) 기능 추가'
  plan.prs.push({ id: 'pr', title, purpose: '본문', scope: '대상' })
  const url = 'https://github.com/example/test/pull/7'
  // No real remote is configured. The wrappers intercept every remote command.
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  process.env.REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  process.env.REMOTE_CALLS = join(dir, 'calls')
  process.env.PATH = bin + ':' + process.env.PATH
  writeFileSync(join(bin, 'git'), `#!/bin/sh
case " $* " in
  *" push "*) echo "push $*" >> "$REMOTE_CALLS"; exit 0 ;;
  *" remote get-url "*) echo "git@github.com:example/test.git"; exit 0 ;;
esac
exec "$REAL_GIT" "$@"
`, { mode: 0o755 })
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
printf '%s\\n' "gh $*" >> "$REMOTE_CALLS"
case "$2" in
  list) echo "$MOCK_PRS" ;;
  create|edit) echo "${url}" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 })
  process.env.MOCK_PRS = '[]'
  assert.equal(git(repository, 'remote'), '')
  const pr = await run('prepare')
  const hash = change(pr, 'file', 'work')
  await run('merge')
  await run('integrate')
  await run('status')
  await run('cleanup')
  assert.equal(existsSync(process.env.REMOTE_CALLS), false)
  assert.equal((await run('publish')).prUrl, url)
  process.env.MOCK_PRS = JSON.stringify([{ url, isCrossRepository: false, headRefName: group.branch }])
  assert.equal((await run('publish')).prUrl, url)
  const calls = readFileSync(process.env.REMOTE_CALLS, 'utf8')
  assert.equal(calls.match(/^push .* origin /gm).length, 2)
  assert.ok(calls.includes(hash + ':refs/heads/' + group.branch))
  assert.equal(calls.match(/gh pr create/g).length, 1)
  assert.ok(calls.includes('create --draft --head ' + group.branch))
  assert.ok(calls.includes('edit ' + url))
  assert.ok(calls.includes('--repo github.com/example/test'))
  assert.ok(calls.includes('--base main --title ' + title))
  assert.equal(existsSync(join(pr.worktree, 'injected')), false)
})

test('a different plan cannot reuse the same final checkout', async t => {
  const { group, plan, run } = fixture(t, true)
  const original = await run('prepare')
  const other = { ...group, id: 'other', branch: 'feature/another-pr' }
  await assert.rejects(groupGit({ ...plan, id: 'other-plan', groups: [other] }, other, 'prepare'), /소유/)
  assert.deepEqual(await run('prepare'), original)
})

test('cleanup retries reconcile removed workers after a Task revision conflict', async t => {
  const { group, plan, run } = fixture(t)
  const common = require('../dist/runtime/cli/common')
  const { runGroupGit } = require('../dist/runtime/cli/plan-git')
  const { agents } = await run('prepare')
  change(agents.a, 'a', 'test')
  change(agents.b, 'b', 'test')
  await run('merge')
  const nodes = group.phaseIds.map(id => ({ id, parentTaskId: plan.id, status: 'completed',
    revision: 1, workingDirectory: agents[id].worktree }))
  const workers = nodes.map(({ id }) => ({ taskId: id, dependsOn: [] }))
  const phases = nodes.map(({ id }) => ({ id, taskId: id }))
  let conflict = true
  t.mock.method(common, 'request', async (method, params) => {
    if (method === 'plan.show') return { ...plan, revision: 1, status: 'confirmed', phases, workers }
    if (method === 'work.show') return { nodes, checks: [] }
    if (method === 'session.list') return []
    if (method === 'work.add') return
    assert.equal(method, 'task.update')
    if (conflict) throw Error('Task revision conflict')
    Object.assign(nodes.find(n => n.id === params.taskId), params.patch)
  })
  const cleanup = () => runGroupGit(plan.id, group.id, 'cleanup', 1, false)
  await assert.rejects(cleanup(), /revision conflict/)
  assert.equal(existsSync(nodes[0].workingDirectory), false)
  nodes[1].workingDirectory = group.repository
  conflict = false
  await cleanup()
  assert.deepEqual(nodes.map(n => n.workingDirectory), [null, group.repository, agents.merge.worktree])
})

test('automatic Dev waits for integration and builds the final checkout using a local Compose override', async t => {
  const { DevManager } = require('../dist/runtime/main/dev')
  const { DevBuilds } = require('../dist/runtime/main/dev-builds')
  const { withLocalDev } = require('../dist/runtime/runtime/dev-link')
  const { dir, repository, group, plan, run } = fixture(t, true)
  const composeFile = join(dir, 'compose.yaml')
  writeFileSync(composeFile, 'untouched')
  change({ worktree: repository }, 'Dockerfile', 'FROM scratch\nCOPY base /base')
  const taskId = 'root'
  Object.assign(plan, { taskId, revision: 1, status: 'draft', history: [{ revision: 1 }], workers: [],
    phases: [{ id: 'a', status: 'completed' }], tests: [] })
  const request = async method => {
    if (method === 'plan.show') return structuredClone(plan)
    if (method === 'plan.implementAssigned') return
    assert.equal(method, 'work.show')
    return { rootId: taskId, nodes: [], checks: [] }
  }
  const commands = []
  const manager = new DevManager(dir, async args => {
    commands.push(args)
    if (args[1] === 'ls') return JSON.stringify([{ Name: 'local', ConfigFiles: composeFile }])
    if (args[0] === 'image') return 'sha256:' + 'a'.repeat(64)
    if (args[0] === 'ps') return ''
    const override = args[5] === '--file' && JSON.parse(readFileSync(args[6], 'utf8'))
    const context = override ? override.services.api.build.context : repository
    if (args.includes('config')) return JSON.stringify({ name: 'local', services: { api: { build: { context } } } })
    assert.deepEqual(args.slice(-2), ['build', 'api'])
    assert.equal(context, group.worktree)
    assert.equal(readFileSync(join(context, 'base'), 'utf8'), 'integrated code')
    return ''
  })
  const queue = new DevBuilds(request, manager, () => {})
  await queue.implement({ taskId, planId: plan.id, revision: plan.revision, sessionId: 'main' })
  assert.equal(withLocalDev(dir, plan).dev.services[0].worktree, group.worktree)
  assert.equal(existsSync(group.worktree), false)
  plan.status = 'confirmed'
  plan.revision++
  const branch = await run('prepare')
  change(branch, 'base', 'integrated code')
  await queue.check()
  assert.equal(withLocalDev(dir, plan).devBuild.state, 'waiting')
  assert.equal(commands.some(args => args.includes('build')), false)
  await run('integrate')
  await queue.check()
  assert.equal(withLocalDev(dir, plan).devBuild.state, 'ready', withLocalDev(dir, plan).devBuild.message)
  assert.equal(commands.filter(args => args.includes('build')).length, 1)
  assert.equal(commands.some(args => args.includes('up')), false)
  assert.equal(readFileSync(composeFile, 'utf8'), 'untouched')
  assert.equal(readFileSync(join(repository, 'base'), 'utf8'), 'start')
})

test('t-targets: worker commits are pending integration and the integration copy is never a push target', async t => {
  const {run,group,plan,repository,dir,start}=fixture(t)
  const prepared=await run('prepare')
  git(repository,'remote','add','origin',join(dir,'test.git'))
  git(repository,'update-ref','refs/remotes/origin/'+group.branch,start)
  const sha=change(prepared.agents.a,'change','new')
  const { managedLocations }=require('../dist/runtime/runtime/group-git')
  const { workspaceStatus }=require('../dist/runtime/main/workspace-git')
  const status=await workspaceStatus(managedLocations(plan,group))
  const repo=status.repositories[0]
  assert.deepEqual(repo.commits.map(c=>c.sha),[sha])
  assert.equal(repo.commits[0].targets[0].kind,'integration')
  assert.equal(repo.trees.find(tree=>tree.role==='integration')?.comparison.kind,'copy')
})

test('t-first-push: 12 PR worktrees, 25 occurrences, 23 unique candidates, no ancestor guessing', async t => {
  const { managedLocations } = require('../dist/runtime/runtime/group-git')
  const { workspaceStatus } = require('../dist/runtime/main/workspace-git')
  const locations=[]
  const names=[]
  for (const counts of [[5,3,2,2,2,2],[3,2,2],[1,0],[1]]) {
    const {plan,group,run,repository,dir}=fixture(t,true)
    git(repository,'remote','add','origin',join(dir,'empty.git'))
    let shared
    for (const [i,n] of counts.entries()) {
      const item={...group,id:'pr'+i,branch:'pr'+i}
      const pr=await run('prepare',item)
      if (i===1 && n && shared) git(pr.worktree,'merge','--ff-only',shared)
      for(let j=i===1 && shared ? 1 : 0;j<n;j++) {
        const sha=change(pr,'content',i+'-'+j)
        if (i===0 && j===0) shared=sha
      }
      const location=managedLocations(plan,item).find(l=>l.role==='pr')
      locations.push(location)
      if (!i) names.push((await require('../dist/runtime/runtime/git-status').repositoryIdentity(pr.worktree)).repoId)
    }
  }
  const absent=async()=>({at:Date.now()})
  const {repositories}=await workspaceStatus(locations,absent)
  assert.equal(repositories.flatMap(repo=>repo.trees).length,12)
  assert.equal(repositories.flatMap(repo=>repo.trees.flatMap(tree=>tree.files)).length,0)
  assert.equal(repositories.flatMap(repo=>repo.commits.flatMap(c=>c.targets)).length,25)
  assert.deepEqual(names.map(id=>repositories.find(r=>r.repoId===id).commits.length),[15,6,1,1])
  assert.ok(repositories.every(repo=>repo.trees.every(t=>t.comparison.kind==='first')))
  const first=locations[0]
  const marker=join(git(first.directory,'rev-parse','--absolute-git-dir'),'munni-group.json')
  const record=JSON.parse(readFileSync(marker))
  record.start=git(locations[1].directory,'rev-parse','HEAD')
  writeFileSync(marker,JSON.stringify(record))
  const invalid=await workspaceStatus([first,{...locations[1],owner:'other'}],absent)
  assert.ok(invalid.repositories[0].trees.every(t=>t.comparison.kind==='unknown'))
  assert.equal(invalid.repositories[0].commits.length,0)
})
