const test = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { mkdtempSync, mkdirSync, realpathSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { groupGit } = require('../dist/runtime/runtime/group-git')
const { launchWorker, workerOwner, cancelWorkerLaunch } = require('../dist/runtime/server/worker-launch')
const { PlanRouting, workerPrompt, requestImplementation } = require('../dist/runtime/server/plan-review')

const profile = { model: 'gpt-6.3-astra', effort: 'high' }

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'munni-routing-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const records = {}, roots = {}, plans = {}, members = {}, terminals = {}, sent = [], pages = []
  const inbox = new Map()
  function attach(id, groupId) {
    const member = { sessionId: id, groupId, threadId: 'thread-' + id, generation: 1 }
    members[id] = member
    return member
  }
  for (const id of ['A', 'B']) {
    const child = id + '-worker'
    records[id] = { id, parentTaskId: null }
    records[child] = { id: child, parentTaskId: id, workingDirectory: dir }
    terminals[id] = { id, paneId: 'p' + id, taskId: id, processStatus: 'running', initialCwd: dir }
    roots[id] = { id, mainRef: attach(id, id).threadId }
    plans[id] = {
      id: 'plan-' + id, taskId: id, goal: 'only ' + id, revision: 4, status: 'confirmed',
      history: [{ revision: 2 }], phases: [{ id: 'code', taskId: child, status: 'pending' }],
      workers: [{ taskId: child, worktree: dir, commitIds: [], dependsOn: [] }], tests: [], prs: [],
    }
  }
  const sessions = {
    list: () => Object.values(terminals), info: id => terminals[id], refreshAgents() {},
    foreground: id => members[id] && 'codex', codexSuspended: id => terminals[id].suspended,
    managedCodex: id => !!members[id], quickState: id => terminals[id].state ?? 'ready',
    sendReview: () => assert.fail('unexpected PTY submission'),
  }
  const agents = {
    prune() {}, caller: id => members[id] && ({ provider: 'codex', conversationId: members[id].threadId }),
    reference: id => members[id]?.threadId, directory: id => terminals[id].initialCwd,
  }
  const codex = {
    session: id => members[id], owner: thread => Object.values(members).find(m => m.threadId === thread),
    bindTask: (member, task) => assert.equal(member.groupId, task),
    async request(member, method, params) {
      if (method === 'thread/turns/list') return { data: inbox.get(member) ?? [] }
      assert.equal(method, 'turn/start')
      const text = params.input[0].text
      sent.push({ member, text })
      const turn = { id: 'turn-' + sent.length, items: [{ type: 'userMessage', content: [{ text }] }] }
      if (!member.drop) inbox.set(member, [turn])
      if (member.lost || member.drop) throw new Error('lost reply')
      return { turn }
    },
  }
  const layout = {
    checkLink(link, task) { assert.equal(terminals[link.sessionId].taskId, task) },
    current: id => ({ tabId: 'workspace', sessionId: id, paneId: terminals[id].paneId }),
    killSession: id => { delete terminals[id] },
    addPage(tabId, { cwd }, { taskId, execution }) {
      const id = 's' + pages.length
      terminals[id] = { id, paneId: 'p' + id, taskId, initialCwd: cwd, processStatus: 'running' }
      pages.push({ cwd, execution, taskId })
      return { sessionId: id, paneId: 'p' + id, taskId, tabId }
    },
  }
  const store = { show: id => plans[id] }
  const work = { show: id => ({ nodes: [roots[id]] }) }
  const services = { sessions, layout, agents, tasks: { get: id => records[id] }, plans: store,
    choices: { read: () => ({ 'phase/code': profile }) }, routing: new PlanRouting(store, work, sessions, agents, codex) }
  function call(taskId, sessionId, caller = taskId, workerId = taskId + '-worker') {
    return launchWorker({ method: sessionId ? 'plan.dispatch' : 'plan.launch', params: {
      taskId, workerId, revision: plans[taskId].revision, sessionId, link: layout.current(caller),
    } }, services)
  }
  function start(pane) {
    const main = workerOwner(services, pane.taskId, pane.sessionId)
    return attach(pane.sessionId, main.groupId)
  }
  return { dir, members, terminals, plans, roots, records, sent, pages, call, start, services, codex, attach }
}

test('u-dispatch: concurrent launch, edited assignment and lost acknowledgement', async t => {
  const f = fixture(t)
  const [first, second] = await Promise.all([f.call('A'), f.call('A')])
  assert.equal(first.sessionId, second.sessionId)
  assert.equal(f.pages.length, 1)
  const member = f.start(first)
  const dispatch = () => f.call('A', first.sessionId)
  const stale = dispatch()
  const plan = f.plans.A
  f.plans.A = { ...plan, revision: 5, goal: 'reviewed A', history: [{ revision: 5 }] }
  await assert.rejects(stale, /changed/)
  assert.equal(f.sent.length, 0)
  assert.equal(f.call('A').sessionId, first.sessionId)
  f.terminals[first.sessionId].state = 'running'
  await assert.rejects(dispatch(), /ready/)
  f.terminals[first.sessionId].state = 'ready'
  member.lost = true
  const [a, b] = await Promise.all([dispatch(), dispatch()])
  assert.equal(a.turnId, 'turn-1')
  assert.deepEqual(a, b)
  assert.deepEqual(f.sent, [{ member, text: workerPrompt(f.plans.A, first.taskId) }])
  assert.match(f.sent[0].text, /reviewed A/)
  f.plans.A.revision++
  assert.equal((await dispatch()).turnId, a.turnId)
  assert.equal(f.sent.length, 1)
  const other = f.call('B')
  f.start(other).drop = true
  await assert.rejects(f.call('B', other.sessionId), /uncertain/)
  await assert.rejects(f.call('B', other.sessionId), /uncertain/)
  assert.equal(f.sent.length, 2)
  assert.match(f.sent[1].text, /only B/)
  assert.equal(f.sent[1].member.groupId, 'B')
  assert.doesNotMatch(f.sent[1].text, /reviewed A/)
})

test('u-tree-check: only the author and assigned group, parent, model and Git checkout may dispatch', async t => {
  const f = fixture(t)
  const plan = f.plans.A
  const worker = plan.workers[0]
  const repo = join(f.dir, 'repo')
  mkdirSync(repo)
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' })
  git(repo, 'init', '-b', 'main')
  git(repo, 'commit', '--allow-empty', '-m', 'init')
  const group = { id: 'g', phaseIds: ['code'], repository: repo, worktree: join(f.dir, 'result'), branch: 'feature/a', base: 'main' }
  plan.groups = [group]
  const setup = await groupGit(plan, group, 'prepare')
  const cwd = setup.agents.code.worktree
  const task = f.records[worker.taskId]
  worker.worktree = cwd
  assert.throws(() => f.call('B', undefined, 'B', worker.taskId), /Unknown worker/)
  f.terminals.copy = { ...f.terminals.A, id: 'copy' }
  f.attach('copy', 'B')
  const target = { taskId: 'A', sessionId: 'copy', planId: plan.id, revision: plan.revision }
  assert.throws(() => requestImplementation(target, f.services.plans, f.services.tasks, f.services.sessions, f.services.routing), /author/)
  assert.throws(() => f.call('A', undefined, 'copy'), /author/)
  worker.dependsOn = ['prev']
  f.records.prev = { parentTaskId: 'A', status: 'pending' }
  assert.throws(() => f.call('A'), /선행/)
  f.records.prev.status = 'completed'
  assert.throws(() => f.call('A'), /prepare/)
  task.workingDirectory = cwd
  git(cwd, 'switch', '-c', 'wrong')
  assert.throws(() => f.call('A'), /브랜치/)
  git(cwd, 'switch', group.branch)
  f.roots.A.implementation = { planId: 'old', planRevision: 4, conversationRef: 'thread-copy' }
  const pane = await f.call('A')
  assert.deepEqual(f.pages, [{ cwd, execution: profile, taskId: worker.taskId }])
  const member = f.start(pane)
  const dispatch = async () => f.call('A', pane.sessionId)
  f.terminals[pane.sessionId].initialCwd = repo
  await assert.rejects(dispatch(), /worktree/)
  f.terminals[pane.sessionId].initialCwd = cwd
  member.groupId = 'B'
  await assert.rejects(dispatch(), /group/)
  member.groupId = 'A'
  f.terminals.A.suspended = true
  await assert.rejects(dispatch(), /changed/)
  f.terminals.A.suspended = false
  task.parentTaskId = 'B'
  await assert.rejects(dispatch(), /Unknown worker/)
  task.parentTaskId = 'A'
  assert.equal(f.sent.length, 0)
  await dispatch()
  assert.deepEqual(f.sent, [{ member, text: workerPrompt(plan, worker.taskId) }])
  const b = f.call('B')
  cancelWorkerLaunch(f.services, b.taskId, b.sessionId)
  assert.ok(!f.terminals[b.sessionId])
  assert.ok(f.terminals[pane.sessionId])
})

test('u-tree-check: reopened legacy plans show the action but recheck author and revision before delivery', async t => {
  require('./helpers/register-renderer.cjs')
  const { createElement } = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const { TreePlanActions } = require('../src/renderer/TreePlanActions')
  const runtime = require('react/jsx-runtime')
  let action
  const original = runtime.jsxs
  t.mock.method(runtime, 'jsxs', (type, props, ...rest) => {
    if (type === 'button' && props.title?.startsWith('현재 버전을 승인하고')) action = props
    return original(type, props, ...rest)
  })
  const plan = { id: 'plan-A', taskId: 'A', revision: 4, status: 'confirmed' }
  const main = { taskId: 'A', id: 'main', processStatus: 'running', agent: 'codex', agentState: 'idle' }
  const other = { ...main, id: 'other' }
  const render = (sessions, completed = false) => {
    action = undefined
    return renderToStaticMarkup(createElement(TreePlanActions, { plan, sessions, completed, connected: true, feedback: {} }))
  }
  assert.match(render([main], true), /disabled=""[^>]+이미 구현이 완료된 계획이에요/)
  assert.match(render([main]), /<button type="button" class="preferred" title="현재 버전을 승인하고/)
  render([main, other])
  assert.equal(action.disabled, true)
  render([{ ...main, conversationRef: 'unknown' }])
  assert.equal(action.disabled, true)
  render([{ ...main, agentState: 'waiting' }])
  assert.equal(action.disabled, true)

  const sent = []
  let root, live
  global.window = { munni: {
    work: { show: async () => ({ rootId: 'A', nodes: [root] }) },
    layout: { snapshot: async () => ({ sessions: live }) },
    plans: { implement: async target => sent.push(target) },
  } }
  t.after(() => { delete global.window })
  async function click(overrides, sessions = [main]) {
    root = { id: 'A', ownPlan: { id: plan.id, revision: 4 }, ...overrides }
    live = sessions
    render([main])
    assert.equal(action.disabled, false)
    action.onClick()
    await new Promise(setImmediate)
  }
  await click({ ownPlan: { id: plan.id, revision: 5 } })
  await click({ mainRef: 'different-author' })
  await click({ implementation: { sessionId: 'other' } })
  await click({}, [main, other])
  await click({}, [{ ...main, taskId: 'B' }])
  assert.deepEqual(sent, [])
  await click({})
  assert.deepEqual(sent, [{ taskId: 'A', planId: plan.id, revision: 4, sessionId: 'main' }])
})
