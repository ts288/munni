const test = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { Worktrees, readGit } = require('../dist/runtime/main/git')
const { gitGraph } = require('../dist/runtime/shared/git-graph')

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'munni git-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'main repo')
  mkdirSync(root)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  git('init', '-q', '-b', 'main')
  return { dir, root, git }
}

test('local graph follows HEAD, keeps merge parents, isolates worktrees and excludes remote refs', async t => {
  const { dir, root, git } = fixture(t)
  const worker = join(dir, 'frontend')
  const empty = await readGit(root, 'task', 30)
  assert.deepEqual(empty.status, { root, changed: 0, branch: 'main' })
  writeFileSync(join(root, 'old name'), 'base')
  git('add', '.')
  git('commit', '-qm', 'base')
  git('worktree', 'add', '-qb', 'feat/ui', worker)
  git('-C', worker, 'commit', '--allow-empty', '-qm', 'worker · 표시')
  git('commit', '--allow-empty', '-qm', 'backend')
  git('merge', '--no-ff', '-qm', 'merge UI', 'feat/ui')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('tag', 'v1')
  git('mv', 'old name', 'new name')
  mkdirSync(join(root, 'new dir'))
  writeFileSync(join(root, 'new dir', 'a\nfile'), 'one')
  writeFileSync(join(root, 'new dir', 'b'), 'two')
  const before = readFileSync(join(root, '.git', 'index'))
  const [main, child, page] = await Promise.all([
    readGit(root, 'task', 12), readGit(worker, 'agent', 12), readGit(root, 'task', 2),
  ])
  assert.equal(main.error, undefined)
  assert.equal(main.status.changed, 3)
  assert.equal(child.status.changed, 0)
  assert.deepEqual(child.commits.map(c => c.subject), ['worker · 표시', 'base'])
  assert.equal(main.status.branch, 'main')
  assert.equal(child.status.branch, 'feat/ui')
  assert.deepEqual(main.commits.map(c => c.subject), ['merge UI', 'worker · 표시', 'backend', 'base'])
  assert.deepEqual(main.commits.flatMap(c => c.branches), ['main', 'feat/ui'])
  assert.equal(main.commits[0].hash, main.status.head)
  assert.equal(main.commits[0].parents[1], child.status.head)
  assert.equal(main.more, false)
  assert.equal(page.more, true)
  assert.deepEqual(page.commits, main.commits.slice(0, 2))
  assert.deepEqual(readFileSync(join(root, '.git', 'index')), before)
  const graph = gitGraph(main.commits)
  assert.equal(graph.columns, 2)
  assert.deepEqual(graph.rows[0].edges.map(edge => edge.to), [0, 1])
  assert.deepEqual(graph.rows[2].edges.map(edge => edge.to), [0, 0])
  assert.deepEqual(graph.rows[3].edges, [])
  git('-C', worker, 'checkout', '-q', '--detach', 'HEAD^')
  const detached = await readGit(worker, 'agent', 80)
  assert.equal(detached.status.branch, undefined)
  assert.equal(detached.commits.length, 1)
  assert.equal(detached.commits[0].hash, detached.status.head)
})

test('agent paths, current shell, plan fallback and persistent manual links follow the right target', async t => {
  const { dir, root, git } = fixture(t)
  const child = join(dir, 'worker')
  git('commit', '--allow-empty', '-qm', 'main work')
  git('worktree', 'add', '-qb', 'new-feature', child)
  git('-C', child, 'commit', '--allow-empty', '-qm', 'feature work')
  const main = { taskId: 'a', sessionId: 's1' }
  const worker = { taskId: 'b', sessionId: 's2' }
  const sessions = [main, worker].map(({ taskId, sessionId }, i) => ({
    id: sessionId, paneId: 'p' + i, taskId, processStatus: 'running', initialCwd: root, agentCwd: i ? child : root,
  }))
  const client = { async request(method, params) {
    if (method === 'layout.snapshot') return { sessions }
    if (method === 'task.get') return { id: params.taskId, effectiveWorkingDirectory: root, parentTaskId: params.taskId === 'b' ? 'a' : null }
    if (method === 'plan.show') return { workers: [{ taskId: 'b', worktree: '../worker' }] }
    throw Error(method)
  } }
  const file = join(dir, 'overrides.json')
  const service = new Worktrees(client, file)
  assert.equal((await service.read(main, 80)).commits[0].subject, 'main work')
  assert.equal((await service.read(worker, 80)).commits[0].subject, 'feature work')
  assert.equal((await service.read({ taskId: 'b' }, 0)).status.root, child)
  await assert.rejects(service.read({ taskId: 'a', sessionId: 's2' }, 1), /terminal changed/)
  await assert.rejects(service.read({ directory: root }, 1), /Invalid Git target/)
  await assert.rejects(service.read(main, -1), /Invalid Git history/)
  assert.equal(await service.connect(main, async () => child), true)
  assert.equal(await service.connect(main, async () => undefined), false)
  await assert.rejects(service.connect(main, async () => dir), /local Git worktree/)
  const restarted = new Worktrees(client, file)
  sessions[0].id = main.sessionId = 'other-pty'
  assert.equal((await restarted.read(main, 0)).status.root, child)
  assert.equal((await restarted.read(worker, 0)).source, 'agent')
  await restarted.connect(worker, async () => root)
  assert.equal((await restarted.read(worker, 0)).status.root, root)
  assert.equal((await restarted.read(main, 0)).status.root, child)
  await restarted.connect(main, undefined)
  assert.equal((await restarted.read(main, 0)).status.root, root)
  assert.equal((await restarted.read(worker, 0)).source, 'manual')
  assert.match((await readGit(dir, 'task', 80)).error, /No readable/)
  sessions[0].taskId = sessions[0].agentCwd = undefined
  assert.equal((await restarted.read({ sessionId: main.sessionId }, 80)).status.root, root)
  if (['darwin', 'linux'].includes(process.platform)) {
    const shell = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: child, stdio: 'ignore' })
    t.after(() => shell.kill())
    sessions[0].pid = shell.pid
    assert.equal((await restarted.read({ sessionId: main.sessionId }, 80)).status.root, child)
  }
})

test('graph edges stay on their parent lanes across a three-parent merge and a shared ancestor', () => {
  const commits = [
    ['M', 'A', 'B', 'C'], ['C', 'D'], ['B', 'E', 'D'], ['E', 'D'], ['A', 'D'], ['D'],
  ].map(([hash, ...parents]) => ({ hash, parents }))
  const { rows, columns } = gitGraph(commits)
  assert.equal(columns, 3)
  rows.forEach(({ commit, column, edges, lanes }, i) => {
    const next = rows[i + 1]?.lanes ?? []
    assert.deepEqual(edges.filter(e => e.from === column).map(e => next[e.to].hash), commit.parents)
    for (const edge of edges.filter(e => e.from !== column)) {
      assert.deepEqual(lanes[edge.from], next[edge.to])
    }
  })
})
