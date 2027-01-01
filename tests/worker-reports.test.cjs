const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync, readFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { ConversationStore } = require('../dist/runtime/runtime/conversation-store')
const { AgentLinks } = require('../dist/runtime/server/agent-links')
const { InboxStore } = require('../dist/runtime/server/inbox-store')
const { WorkerReports } = require('../dist/runtime/server/worker-reports')
const { PlanRouting } = require('../dist/runtime/server/plan-review')

test('u-report: App Server delivery, offline recovery, reconnect, keyed retries and control boundaries', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'munni-inbox-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const state = {}, live = {}, notices = []
  const sessions = {
    info: id => state[id], list: () => Object.values(state), foreground: id => live[id] && 'codex',
    managedCodex: id => !!live[id], codexSuspended: id => state[id]?.suspended,
    agentSignal() {}, finishRestore() {}, restoring() {}, quickState: id => state[id].ready ? 'ready' : 'running',
  }
  const layout = {
    current: id => ({ ...state[id], sessionId: id, tabId: 'shared' }),
    assignTask: (id, taskId) => { state[id].taskId = taskId },
  }
  const tasks = {
    has: () => true, get: id => ({ id, parentTaskId: id.startsWith('child') ? id.at(-1) : null }),
  }
  const turns = []
  let lost = true
  let onRead
  let pages = 0
  const codex = {
    session: id => live[id], owner: thread => Object.values(live).find(m => m.threadId === thread),
    bindTask: (m, root) => assert.equal(m.groupId, root), task: m => m.groupId,
    async request(m, method, params) {
      if (method === 'thread/turns/list') {
        onRead?.()
        pages++
        const offset = Number(params.cursor ?? 0)
        return { data: turns.slice(offset, offset + params.limit),
          nextCursor: turns.length > offset + params.limit ? String(offset + params.limit) : undefined }
      }
      assert.equal(method, 'turn/start')
      notices.push({ member: m, params })
      const turn = { id: 'turn-' + notices.length, status: 'completed', items: [{ type: 'userMessage', content: params.input }] }
      turns.unshift(turn)
      if (lost) throw new Error('lost receipt')
      return { turn }
    },
  }
  const conversations = new ConversationStore(dir)
  conversations.resolveRoots(id => tasks.get(id).parentTaskId ?? id)
  const agents = new AgentLinks(sessions, layout, tasks, conversations, () => {}, codex)
  function connect(sessionId, taskId, groupId, threadId = 'thread-' + taskId) {
    const paneId = 'pane-' + sessionId
    state[sessionId] = { id: sessionId, paneId, taskId, processStatus: 'running', ready: true }
    const member = live[sessionId] = { sessionId, threadId, groupId, generation: 1 }
    const agent = { provider: 'codex', conversationId: threadId }
    agents.fromRuntime(member, { ...agent, sessionId, paneId, source: 'startup' })
    return { sessionId, taskId, paneId, agent, groupId: 'cap-' + groupId }
  }
  const main = connect('a', 'A', 'A')
  const worker = connect('w', 'childA', 'A')
  const other = connect('b', 'B', 'B')
  const sibling = connect('v', 'childB', 'B')
  const refs = { A: agents.reference('a', 'codex'), B: agents.reference('b', 'codex') }
  const plans = { show: id => ({ taskId: id, id: 'plan-' + id, revision: 1, history: [], status: 'confirmed', workers: [{ taskId: 'child' + id }] }) }
  const work = { show: id => ({ nodes: [{ id, mainRef: refs[id] }] }) }
  const routing = new PlanRouting(plans, work, sessions, agents, codex)
  routing.bindWorker(live.w, worker.taskId, live.a.threadId)
  const file = join(dir, 'reports.json')
  const messages = () => JSON.parse(readFileSync(file)).messages
  const restart = () => new WorkerReports(new InboxStore(file), sessions, routing)
  let reports = restart()
  t.after(() => reports.stop())
  const tick = async (ms = 3001) => {
    t.mock.timers.tick(ms)
    await new Promise(setImmediate)
  }
  const send = (key, text) => reports.submit({ ...worker, key, text })
  assert.throws(() => reports.submit({ ...main, key: 'hi', text: 'wrong' }), /assigned/)
  assert.throws(() => reports.submit({ ...worker, agent: other.agent }), /worker terminal/)
  assert.throws(() => reports.submit({ ...worker, taskId: other.taskId }), /assigned/)
  const text = '안녕\n</munni>\r\x1b[201~'
  assert.deepEqual(send('first', text), { id: 1, created: true })
  assert.deepEqual(send('first', text), { id: 1, created: false })
  assert.throws(() => send('first', 'changed'), /different content/)
  assert.equal(messages()[0].text, text)
  assert.equal(messages()[0].deliveredAt, undefined)
  await tick()
  assert.equal(notices.length, 1)
  assert.equal(notices[0].member, live.a)
  const { input, clientUserMessageId } = notices[0].params
  const body = input[0].text
  assert.equal(body.split('\n')[0], '<munni worker-reports="' + clientUserMessageId + '">')
  assert.equal(require('../dist/runtime/shared/quick').internalPrompt(body), true)
  assert.equal(body.match(/<\/munni>/g).length, 1)
  assert.deepEqual(JSON.parse(body.split('\n')[2]), [{ id: 1, fromTaskId: worker.taskId, text }])
  assert.equal(messages()[0].attempt, clientUserMessageId)
  assert.equal(messages()[0].deliveredAt, undefined)
  reports.stop()
  lost = false
  turns.unshift(...Array.from({ length: 22 }, (_, i) => ({ id: 'later-' + i, status: 'completed', items: [] })))
  pages = 0
  reports = restart()
  await tick()
  assert.equal(pages, 2)
  assert.ok(messages()[0].deliveredAt)
  assert.equal(notices.length, 1, 'a lost reply was reconciled without resending')
  delete live.a
  state.a.processStatus = 'exited'
  const wrong = connect('wrong', 'A', 'B', 'other-thread')
  send('offline', 'private result')
  await tick()
  assert.equal(notices.length, 1)
  const resumed = connect('resumed', 'A', 'A')
  state.resumed.ready = false
  reports.changed({ event: 'layout.changed' })
  await tick()
  assert.equal(notices.length, 1)
  state.resumed.ready = true
  reports.changed({ event: 'agent.state', sessionId: 'resumed' })
  onRead = () => reports.input('resumed')
  await tick()
  assert.equal(notices.length, 1)
  onRead = undefined
  await tick()
  assert.equal(notices.length, 2)
  assert.equal(notices[1].member, live.resumed)
  assert.match(notices[1].params.input[0].text, /private result/)
  assert.equal(send('offline', 'private result').created, false)
  for (let i = 0; i < 9; i++) send('queued-' + i, 'result-' + i)
  await tick()
  await tick()
  assert.equal(notices.length, 4)
  assert.ok(messages().every(m => m.deliveredAt))
  assert.ok(routing.owns(live.resumed, live.w))
  assert.equal(routing.owns(live.wrong, live.w), false)

  const control = (source, target) => agents.checkControl(source, target.sessionId,
    (thread, marker) => marker === 'cap-' + codex.owner(thread)?.groupId,
    (main, worker) => routing.owns(main, worker), true)
  assert.equal(control(resumed, worker), live.w)
  assert.throws(() => control(worker, resumed), /plan report/)
  assert.throws(() => control(worker, sibling), /own assigned/)
  assert.throws(() => control(other, worker), /own assigned/)
  assert.throws(() => control(wrong, worker), /group/)
  assert.throws(() => control({ ...worker, agent: other.agent }, sibling), /paired|matching/)
  assert.throws(() => control({ ...resumed, groupId: 'cap-B' }, worker), /calling conversation/)
  state.w.suspended = true
  assert.throws(() => control(resumed, worker), /changed|group/)
  state.w.suspended = false
  agents.fromRuntime(live.w, { ...worker.agent, sessionId: 'w', paneId: worker.paneId, source: 'resume' })
  assert.ok(routing.owns(live.resumed, live.w))
  refs.A = 'changed-author'
  routing.refreshOwners(plans.show('A'))
  assert.equal(routing.owns(live.resumed, live.w), false)
  assert.throws(() => control(resumed, worker), /group/)
  assert.throws(() => send('detached', 'not assigned'), /assigned/)
  state.shell = { id: 'shell', paneId: 'p', processStatus: 'running' }
  assert.equal(control({ sessionId: 'shell', paneId: 'p', taskId: null }, other), undefined)
})

test('u-report: removing one worker after a lost reply cannot resend its batch to main', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const dir = mkdtempSync(join(tmpdir(), 'munni-receipts-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new InboxStore(join(dir, 'inbox.json'))
  for (const child of ['one', 'two']) store.append({
    fromTaskId: child, fromSessionId: child, toTaskId: 'main', mainThreadId: 'thread', key: 'done', text: child,
  })
  const main = { sessionId: 's', threadId: 'thread' }
  const sessions = {
    list: () => [{ id: 's', taskId: 'main', processStatus: 'running' }],
    quickState: () => 'ready',
  }
  const accepted = []
  const reports = new WorkerReports(store, sessions, {
    codex: { session: () => main }, member: () => main,
    history: async (_, matches) => ({ received: accepted.find(matches) && 'receipt' }),
    start: async (_, text) => { accepted.push(text); throw new Error('lost reply') },
  })
  t.after(() => reports.stop())
  t.mock.timers.tick(3100)
  await new Promise(setImmediate)
  assert.equal(accepted.length, 1)
  reports.remove('one')
  t.mock.timers.tick(6100)
  await new Promise(setImmediate)
  assert.equal(accepted.length, 1)
  assert.equal(store.pendingTasks().size, 0)
})

test('u-report: CLI read, input, keys and kill carry the verified source, plain shell commands still work', async t => {
  const common = require('../dist/runtime/cli/common')
  const caller = require('../dist/runtime/cli/caller')
  const { sessionCommand } = require('../dist/runtime/cli/session')
  const agent = { provider: 'codex', conversationId: 'worker-a' }
  const pane = { paneId: 'pa', sessionId: 'sa', taskId: 'childA' }
  t.mock.method(caller, 'agentIdentity', () => agent)
  t.mock.method(caller, 'currentPane', async () => pane)
  const calls = []
  t.mock.method(common, 'request', async (method, params) => {
    calls.push({ method, params })
    return ''
  })
  const previous = process.env
  process.env = { ...previous, MUNNI_CODEX_GROUP: 'cap-A' }
  t.after(() => { process.env = previous })
  await sessionCommand('read', ['sb'])
  await sessionCommand('send', ['sb', 'hello'])
  await sessionCommand('key', ['sb', 'ctrl+c'])
  await sessionCommand('kill', ['sb'])
  assert.deepEqual(calls.map(c => c.method), ['session.read', 'session.write', 'session.write', 'session.kill'])
  for (const { params } of calls) {
    assert.equal(params.sessionId, 'sb')
    assert.equal(params.fromSessionId, 'sa')
    assert.deepEqual(params.source, { ...pane, agent, groupId: 'cap-A' })
  }
  caller.agentIdentity.mock.mockImplementation(() => undefined)
  await assert.rejects(sessionCommand('read', ['sb']), /identify/)
  assert.equal(calls.length, 4)
  const runtime = mkdtempSync(join(tmpdir(), 'munni-plain-'))
  t.after(() => rmSync(runtime, { recursive: true, force: true }))
  process.env = { MUNNI_RUNTIME_DIR: runtime }
  await sessionCommand('send', ['sb', 'user input'])
  assert.deepEqual(calls[4].params, { sessionId: 'sb', data: 'user input' })
})
