const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { ConversationStore } = require('../dist/runtime/runtime/conversation-store')
const { AgentLinks } = require('../dist/runtime/server/agent-links')
const { InboxStore } = require('../dist/runtime/server/inbox-store')
const { Inbox } = require('../dist/runtime/server/inbox')
const { PlanRouting } = require('../dist/runtime/server/plan-review')

test('u-report: wait, offline delivery, reconnect, keyed retries and control boundaries', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'munni-inbox-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const state = {}, live = {}, notices = []
  const sessions = {
    info: id => state[id], list: () => Object.values(state), foreground: id => live[id] && 'codex',
    managedCodex: id => !!live[id], codexSuspended: id => state[id]?.suspended,
    agentSignal() {}, finishRestore() {}, restoring() {}, quickState: id => state[id].ready ? 'ready' : 'running',
    wakeInbox: () => assert.fail('never paste a managed wake'),
  }
  const layout = { current: id => ({ ...state[id], sessionId: id, tabId: 'shared' }) }
  const tasks = {
    has: () => true, get: id => ({ id, parentTaskId: id.startsWith('child') ? id.at(-1) : null }),
  }
  const codex = {
    session: id => live[id], owner: thread => Object.values(live).find(m => m.threadId === thread),
    bindTask: (m, root) => assert.equal(m.groupId, root), task: m => m.groupId,
    async request(m, method, params) {
      notices.push({ member: m, method, params })
      throw new Error('lost wake response')
    },
  }
  const agents = new AgentLinks(sessions, layout, tasks, new ConversationStore(dir), () => {}, codex)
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
  const plans = { show: id => ({ taskId: id, id: 'plan-' + id, revision: 1, history: [] }) }
  const work = { show: id => ({ nodes: [{ id, mainRef: refs[id] }] }) }
  const routing = new PlanRouting(plans, work, sessions, agents, codex)
  const inbox = new Inbox(new InboxStore(join(dir, 'reports.json')), tasks, sessions, agents, { plans, routing })
  t.after(() => inbox.stop())
  const socket = Object.assign(new EventEmitter(), { writable: true })
  const waiting = new Promise((resolve, reject) => inbox.wait(main, 30, socket, resolve, reject))
  const first = inbox.send(worker, 'private result', 'first')
  assert.deepEqual(inbox.send(worker, 'private result', 'first'), first)
  assert.deepEqual((await waiting).messages, [first])
  t.mock.timers.tick(4000)
  assert.deepEqual(notices, [])
  assert.deepEqual(inbox.read(other, true).messages, [])
  assert.throws(() => inbox.ack(other, [first.id]), /Unknown report/)
  assert.deepEqual(inbox.read(main, true).messages, [first])
  inbox.ack(main, [first.id])
  delete live.a
  state.a.processStatus = 'exited'
  const wrong = connect('wrong', 'A', 'B', 'other-thread')
  const second = inbox.send(worker, 'never paste this', 'offline')
  assert.equal(inbox.send(worker, 'never paste this', 'offline').id, second.id)
  assert.throws(() => inbox.read(wrong, true), /author/)
  assert.throws(() => inbox.send(worker, 'different', 'offline'), /different content/)
  t.mock.timers.tick(4000)
  assert.deepEqual(notices, [])
  const resumed = connect('resumed', 'A', 'A')
  state.resumed.ready = false
  inbox.changed({ event: 'layout.changed' })
  t.mock.timers.tick(4000)
  assert.deepEqual(notices, [])
  state.resumed.ready = true
  inbox.changed({ event: 'agent.state', sessionId: 'resumed' })
  t.mock.timers.tick(4000)
  await Promise.resolve()
  inbox.send(worker, 'never paste this', 'offline')
  inbox.changed({ event: 'layout.changed' })
  t.mock.timers.tick(8000)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].member, live.resumed)
  assert.equal(notices[0].method, 'turn/start')
  assert.match(notices[0].params.input[0].text, /^<munni>.*inbox read/)
  assert.doesNotMatch(JSON.stringify(notices), /never paste this/)
  assert.deepEqual(inbox.read(resumed, true).messages, [second])
  assert.deepEqual(inbox.read(other, true).messages, [])
  inbox.ack(resumed, [second.id])
  assert.deepEqual(inbox.read(resumed, true).messages, [])
  assert.equal(inbox.send(worker, 'never paste this', 'offline').id, second.id)
  assert.deepEqual(inbox.read(resumed, true).messages, [])

  const control = (source, target) => agents.checkControl(source, target.sessionId,
    (thread, marker) => marker === 'cap-' + codex.owner(thread)?.groupId)
  assert.equal(control(resumed, worker).worker, live.w)
  assert.throws(() => control(worker, resumed), /inbox send/)
  assert.throws(() => control(worker, sibling), /own assigned/)
  assert.throws(() => control(other, worker), /own assigned/)
  assert.throws(() => control(wrong, worker), /group/)
  assert.throws(() => control({ ...worker, agent: other.agent }, sibling), /paired|matching/)
  assert.throws(() => control({ ...resumed, groupId: 'cap-B' }, worker), /calling conversation/)
  state.w.suspended = true
  assert.throws(() => control(resumed, worker), /group/)
  state.shell = { id: 'shell', paneId: 'p', processStatus: 'running' }
  assert.equal(control({ sessionId: 'shell', paneId: 'p', taskId: null }, other), undefined)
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
