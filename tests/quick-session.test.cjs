const assert = require('node:assert/strict')
const test = require('node:test')
const { Screens } = require('../dist/runtime/main/screens')
require('./helpers/register-renderer.cjs')
const { quickSession } = require('../src/renderer/workspace')

test('quick lookup follows the saved pane through a split and restart, never another workspace or a dead shell', () => {
  const target = { tabId: 'workspace', paneId: 'last-quick' }
  const pane = { kind: 'terminal', id: 'last-quick', sessionId: 'restored' }
  const other = { kind: 'terminal', id: 'ordinary', sessionId: 'other' }
  const tab = { id: 'workspace', pages: [{ kind: 'split', first: other, second: pane }] }
  const session = { id: 'restored', paneId: 'last-quick', processStatus: 'running' }
  const snapshot = { tabs: [tab], sessions: [{ ...session, id: 'old' }, session] }
  assert.equal(quickSession(snapshot, target), session)
  assert.equal(quickSession(snapshot, { ...target, tabId: 'other' }), undefined)
  assert.equal(quickSession(snapshot, { ...target, paneId: '' }), undefined)
  session.processStatus = 'exited'
  assert.equal(quickSession(snapshot, target), undefined)
  session.processStatus = 'running'
  tab.pages = [other]
  assert.equal(quickSession(snapshot, target), undefined)
})

function screensFor(t, replay) {
  const calls = []
  const screens = new Screens({
    async request(method, input) {
      calls.push([method, input])
      if (method === 'session.attach') return replay ?? { sequence: 0, cols: 80, rows: 20, history: '' }
    },
  }, () => {})
  t.after(() => screens.clear())
  return { screens, inputs: method => calls.filter(([name]) => name === method).map(([, input]) => input) }
}

test('two windows share one terminal replay, input queue and server subscription', async t => {
  const replay = Promise.withResolvers()
  const { screens, inputs } = screensFor(t, replay.promise)
  const a = screens.attach('shell', 'main')
  const b = screens.attach('shell', 'quick')
  screens.output({ sessionId: 'shell', sequence: 2, data: ' once' })
  replay.resolve({ history: 'ready', sequence: 1, cols: 80, rows: 20 })
  await Promise.all([a, b])
  assert.equal(inputs('session.attach').length, 1)
  assert.equal(screens.frame('shell').lines[0].map(r => r.text).join('').trim(), 'ready once')
  const key = (text, owner) => screens.input('shell', { kind: 'key', code: 'Text', mods: 0, text }, owner)
  await Promise.all([key('one', 'main'), key('two', 'quick')])
  screens.clear('main')
  assert.equal(inputs('session.detach').length, 0)
  await key('three', 'quick')
  assert.deepEqual(inputs('session.write').map(x => x.data), ['one', 'two', 'three'])
  screens.clear('quick')
  assert.equal(inputs('session.detach').length, 1)
})

test('the focused visible window controls the PTY size and releasing it restores the other view', async t => {
  const { screens, inputs } = screensFor(t)
  await screens.attach('shell', 'quick')
  await screens.attach('shell', 'main')
  await screens.resize('shell', 120, 32, 8, 20, 'main')
  screens.focus('quick')
  await screens.resize('shell', 72, 20, 8, 20, 'quick')
  await screens.resize('shell', 110, 30, 8, 20, 'main')
  assert.deepEqual(inputs('session.resize').map(x => x.cols), [120, 72])
  screens.focus('main')
  await screens.resize('shell', 0, 0, 0, 0, 'main')
  await screens.resize('shell', 116, 30, 8, 20, 'main')
  screens.focus('quick')
  await screens.input('shell', { kind: 'composition', active: true }, 'quick')
  screens.clear('quick')
  assert.deepEqual(inputs('session.resize').map(x => x.cols), [120, 72, 110, 72, 116, 72, 116])
  assert.deepEqual(inputs('session.composition').map(x => x.active), [true, false])
  assert.equal(inputs('session.detach').length, 0)
})

test('quick window defaults to 460 × 510 with the same lower right inset', () => {
  const { quickBounds } = require('../dist/runtime/main/quick-settings')
  const area = { x: -1440, y: 24, width: 1440, height: 880 }
  assert.deepEqual(quickBounds(area, 'bottom-center'), { x: -950, y: 374, width: 460, height: 510 })
  assert.equal(quickBounds(area, 'bottom-left').x, -1420)
  const right = quickBounds(area, 'bottom-right')
  assert.deepEqual(right, { x: -480, y: 374, width: 460, height: 510 })
  assert.equal(right.x + right.width, area.x + area.width - 20)
  assert.equal(right.y + right.height, area.y + area.height - 20)
  assert.deepEqual(quickBounds({ x: 20, y: 40, width: 330, height: 400 }, 'bottom-right'),
    { x: 40, y: 60, width: 290, height: 360 })
})

test('manual quick placement survives closing and pointer changes only for this app run', () => {
  const { quickBounds, QuickPlacement } = require('../dist/runtime/main/quick-settings')
  const primary = { id: 1, workArea: { x: 0, y: 30, width: 1280, height: 820 } }
  const left = { id: 2, workArea: { x: -1440, y: 24, width: 1440, height: 880 } }
  const displays = [primary, left]
  const memory = new QuickPlacement()
  const open = display => memory.bounds(display.workArea, 'bottom-right', displays)
  const initial = open(primary)
  memory.remember(initial, primary.id)
  assert.deepEqual(open(left), quickBounds(left.workArea, 'bottom-right'))
  const moved = { ...initial, x: -1300, y: 80 }
  memory.remember(moved, left.id)
  assert.deepEqual(open(primary), moved)
  const resized = { ...moved, width: 492, height: 517 }
  memory.remember(resized, left.id)
  assert.deepEqual(open(primary), resized)
  assert.deepEqual(memory.bounds(primary.workArea, 'bottom-right', [primary]),
    quickBounds(primary.workArea, 'bottom-right', resized))
  const smaller = { id: 2, workArea: { x: -400, y: 20, width: 400, height: 480 } }
  assert.deepEqual(memory.bounds(primary.workArea, 'bottom-right', [primary, smaller]), smaller.workArea)
  assert.deepEqual(open(primary), resized)
  memory.usePreset()
  assert.deepEqual(memory.bounds(primary.workArea, 'bottom-left', displays), quickBounds(primary.workArea, 'bottom-left', resized))
  assert.deepEqual(new QuickPlacement().bounds(primary.workArea, 'bottom-right', displays), initial)
})

test('quick preferences survive reload and reject invalid launch values', t => {
  const { QuickPreferences } = require('../dist/runtime/main/quick-settings')
  const { mkdtempSync, rmSync } = require('node:fs')
  const dir = mkdtempSync(require('node:os').tmpdir() + '/quick-prefs-')
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const file = dir + '/prefs.json'
  const prefs = new QuickPreferences(file)
  assert.deepEqual(prefs.value, { agent: 'codex', position: 'bottom-center' })
  const settings = prefs.save({ agent: 'claude', position: 'bottom-right' })
  assert.throws(() => prefs.save({ ...settings, agent: 'sh' }))
  assert.throws(() => prefs.save({ ...settings, position: 'top-left' }))
  assert.deepEqual(new QuickPreferences(file).value, settings)
})

test('quick transcripts only include visible messages and final answers', () => {
  const { parseTranscript } = require('../dist/runtime/server/quick-transcript')
  const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n{"broken"'
  const expected = [{ role: 'user', text: '질문' }, { role: 'assistant', text: '**답변**' }]
  assert.deepEqual(parseTranscript('codex', jsonl([
    { type: 'response_item', payload: { type: 'message', role: 'user', message: 'secret instructions' } },
    ...[{ type: 'user_message', message: '질문' }, { type: 'agent_message', message: 'progress', phase: 'commentary' },
      { type: 'exec_command_end', message: 'secret' }, { type: 'agent_message', message: '**답변**', phase: 'final_answer' },
      { type: 'task_complete', last_agent_message: '**답변**' }].map(payload => ({ type: 'event_msg', payload })),
  ])), [])
  const event = (role, content) => ({ type: role, message: { role, content } })
  assert.deepEqual(parseTranscript('claude', jsonl([
    { ...event('user', 'system'), isMeta: true }, event('user', '질문'),
    event('assistant', [{ type: 'text', text: 'tool intro' }, { type: 'tool_use', text: 'call' }]),
    event('user', [{ type: 'tool_result', content: 'secret' }]), event('assistant', [
      { type: 'thinking', text: 'secret' }, { type: 'text', text: '**답변**' },
    ]),
  ])), expected)
})

test('Codex local transcript is never used even on restore', () => {
  const { parseTranscript } = require('../dist/runtime/server/quick-transcript')
  const rows = [
    { type: 'user_message', message: 'Munni 계획 검토 요청 · test' },
    { type: 'task_complete', last_agent_message: 'internal result' },
    { type: 'user_message', message: '요청' },
    { type: 'task_complete', last_agent_message: '답변' },
  ]
  const data = rows.map(payload => JSON.stringify({ type: 'event_msg', payload })).join('\n')
  assert.deepEqual(parseTranscript('codex', data), [])
})

test('u-stop: a stale stop or steer cannot target the next turn, even with the same terminal version', async t => {
  const { QuickChat } = require('../dist/runtime/server/quick-chat')
  const { Chat } = require('../dist/runtime/main/chat')
  const pane = { sessionId: 's', tabId: 't', paneId: 'p', mode: 'chat' }
  const member = { sessionId: 's', threadId: 'thread' }
  const agent = { ...pane, provider: 'codex', conversationId: member.threadId }
  let notify, focused = 'main', typing = false, suspended = false
  const calls = []
  const runtime = {
    session: () => member,
    subscribe(owner, handler) { notify = handler; return () => {} },
    async request(owner, method, params) {
      assert.equal(owner, member)
      if (method === 'thread/turns/list') return { data: [] }
      calls.push([method, params])
      if (method === 'turn/steer') return { turnId: params.expectedTurnId }
      assert.equal(method, 'turn/interrupt')
    },
  }
  const server = new QuickChat({
    info: () => ({ quick: true, processStatus: 'running' }), foreground: () => 'codex',
    quickStart() {}, quickState: () => 'running', stopVersion: () => typing ? undefined : 7,
    codexSuspended: () => suspended, write() { assert.fail('PTY fallback') },
  }, { current: () => pane }, { caller: () => agent }, () => {}, runtime)
  const chat = new Chat({
    async request(method, params) {
      if (method === 'chat.read') return server.show(params, params.main)
      if (method === 'chat.stop') return server.stop(params, params.main)
      assert.equal(method, 'chat.send')
      return server.send(params, params.main)
    },
  }, () => ({}), name => focused === name, () => {})
  t.after(() => { chat.dispose(); server.dispose() })
  const read = () => chat.read(focused, pane)
  const edit = c => ({ ...pane, lease: c.lease, conversation: c.conversation, editor: c.editor })
  const event = (id, status) => notify({
    method: status === 'inProgress' ? 'turn/started' : 'turn/completed',
    params: { threadId: member.threadId, turn: { id, status, items: [] } },
  })
  server.bind(agent)
  chat.view('main', pane)
  event('a', 'inProgress')
  const a = await read()
  assert.equal(typeof a.stopVersion, 'number')
  event('a', 'completed')
  event('b', 'inProgress')
  event('a', 'completed')
  await assert.rejects(chat.stop('main', edit(a), a.stopVersion), /정지할 수 없어요/)
  const b = await read()
  assert.notEqual(b.stopVersion, a.stopVersion)
  await assert.rejects(async () => server.send({ ...edit(b), text: 'old', steerVersion: a.steerVersion }))
  await assert.rejects(async () => server.send({ ...edit(b), text: 'implicit' }))
  typing = true
  await assert.rejects(chat.stop('main', edit(b), b.stopVersion))
  await assert.rejects(async () => server.send({ ...edit(b), text: '보류', steerVersion: b.steerVersion }))
  typing = false
  focused = 'quick'
  chat.view('quick', pane)
  const next = await read()
  await assert.rejects(chat.stop('main', edit(b), b.stopVersion), /활성 입력창/)
  assert.equal(calls.length, 0)
  chat.edit('quick', { ...edit(next), editor: { ...next.editor, text: '추가' } })
  const ready = await read()
  await chat.send('quick', { ...edit(ready), steerVersion: ready.steerVersion })
  assert.equal(calls[0][0], 'turn/steer')
  const params = calls[0][1]
  assert.equal(params.expectedTurnId, 'b')
  assert.equal(params.input[0].text, '추가')
  notify({ method: 'item/completed', params: { threadId: 'thread', turnId: 'b',
    item: { id: 'follow', type: 'userMessage', clientId: params.clientUserMessageId, content: params.input } } })
  const after = await read()
  assert.equal(after.pending, false)
  assert.equal(after.stopVersion, b.stopVersion)
  await chat.stop('quick', edit(after), after.stopVersion)
  await assert.rejects(chat.stop('quick', edit(after), after.stopVersion))
  event('b', 'interrupted')
  assert.equal((await read()).stopVersion, undefined)
  event('c', 'inProgress')
  const latest = await read()
  suspended = true
  await assert.rejects(chat.stop('quick', edit(latest), latest.stopVersion))
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1], ['turn/interrupt', { turnId: 'b' }])
})
