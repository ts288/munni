const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { randomUUID } = require('node:crypto')
const { TerminalNotifications, terminalNotice, notificationLaunch } = require('../dist/runtime/main/notifications')
const { AgentActivity, screenCue } = require('../dist/runtime/server/agent-activity')
const { ShellActivity } = require('../dist/runtime/server/shell-activity')
const { Screen } = require('../dist/runtime/runtime/screen')

function fixture() {
  const shown = [], errors = [], focused = []
  class Notification extends EventEmitter {
    static isSupported() { return true }
    static async getHistory() { return shown }
    constructor(options) { super(); Object.assign(this, options) }
    show() { shown.push(this); this.emit('show') }
  }
  const app = new TerminalNotifications(Notification, id => focused.push(id), message => errors.push(message), true)
  return { app, shown, errors, focused, Notification }
}

const pane = { sessionId: 's', paneId: 'p', workspace: 'Space', name: '2' }
const codex = { ...pane, event: 'agent.state', agent: 'codex' }

test('Munni sends actionable OS notices for live agent transitions and never includes terminal text', () => {
  const { app, shown, focused } = fixture()
  const activity = new AgentActivity(state => app.receive({ ...codex, state }))
  for (const signal of ['submit', 'permission', 'permission', 'stop', 'stop', 'seen', 'interrupt']) activity.signal(signal)
  app.receive({ event: 'session.output', data: 'Secret' })
  app.receive({ ...codex, agent: 'claude', state: 'done', name: '3', paneId: 'other' })
  assert.deepEqual(shown.map(n => n.title), ['입력 또는 권한 승인 필요', '답변 완료', '답변 완료'])
  assert.deepEqual(shown.map(n => n.body), ['Space · Codex · 2', 'Space · Codex · 2', 'Space · Claude Code · 3'])
  assert.equal(new Set(shown.map(n => n.id)).size, 3)
  shown[2].emit('click')
  shown[0].emit('click')
  assert.deepEqual(focused, ['other', 'p'])
  assert.equal(terminalNotice({ event: 'session.exited' }), undefined)
})

test('direct reports suppress fallback notices and keep acknowledged failures read after a Task question', () => {
  const { app, shown } = fixture()
  const activity = new AgentActivity(state => app.receive({ ...codex, state }))
  activity.report('idle')
  activity.observe(1, () => assert.fail('a reporting agent should not need its screen'), 'running')
  activity.report('working')
  activity.signal('permission')
  activity.signal('stop')
  activity.report('error')
  activity.signal('seen')
  activity.report('error')
  activity.signal('request')
  activity.signal('resolved')
  assert.equal(activity.state, 'idle')
  assert.deepEqual(shown.map(n => n.title), ['에이전트 작업 실패', '입력 또는 권한 승인 필요'])
})

test('live work under a Task question refreshes indicators without repeating the waiting alert', () => {
  const states = [], updates = []
  const activity = new AgentActivity(state => states.push(state), () => updates.push(activity.wait?.running))
  const start = id => activity.live({ method: 'turn/started', params: { turn: { id } } })
  start('one')
  activity.signal('request')
  assert.equal(activity.wait.running, true)
  activity.live({ method: 'item/commandExecution/requestApproval', id: 1, params: { turnId: 'one' } })
  assert.equal(activity.wait.running, undefined)
  activity.live({ method: 'serverRequest/resolved', params: { requestId: 1 } })
  assert.equal(activity.wait.running, true)
  assert.deepEqual(states, ['running', 'waiting'])
  assert.deepEqual(updates, [undefined, true])
  // A replacement turn can arrive before the previous turn's completion.
  start('two')
  assert.equal(activity.state, 'running')
  assert.equal(activity.wait, undefined)
  activity.live({ method: 'turn/completed', params: { turn: { id: 'one', status: 'completed' } } })
  assert.equal(activity.state, 'running')
})

test('macOS launch and second-instance forwarding preserve only the clicked pane, once per notice', () => {
  const source = fixture()
  const target = fixture()
  const panes = [randomUUID(), randomUUID()]
  source.app.receive({ ...codex, state: 'waiting', paneId: panes[0] })
  source.app.receive({ ...codex, state: 'done', paneId: panes[1] })
  const response = {
    identifier: source.shown[0].id, actionIdentifier: 'com.apple.UNNotificationDefaultActionIdentifier',
    userInfo: { private: 'do not pass to another process' },
  }
  const forwarded = notificationLaunch(response)
  assert.deepEqual(forwarded, { identifier: response.identifier })
  assert.equal(target.app.openLaunch({ ...response, actionIdentifier: 'com.apple.UNNotificationDismissActionIdentifier' }), false)
  assert.equal(target.app.openLaunch({ identifier: randomUUID() }), false)
  assert.equal(target.app.openLaunch({ identifier: 'munni.unknown.' + randomUUID() }), false)
  assert.equal(target.app.openLaunch({}), false)
  assert.equal(target.app.openLaunch(undefined), false)
  assert.equal(target.app.openLaunch(forwarded), true)
  assert.equal(target.app.openLaunch(response), true)
  assert.equal(target.app.openLaunch({ ...response, identifier: source.shown[1].id }), true)
  assert.deepEqual(target.focused, panes)
  source.shown[0].emit('click')
  source.app.openLaunch(forwarded)
  assert.deepEqual(source.focused, [panes[0]])
})

test('macOS receipt snapshots and notifications restored after restarting focus the original split', async () => {
  const { app, shown, focused, Notification } = fixture()
  const paneId = randomUUID()
  const shell = { ...pane, paneId, event: 'shell.state', state: 'done' }
  app.receive(shell)
  app.receive(shell)
  assert.notEqual(shown[0].id, shown[1].id)
  const snapshots = shown.map(({ id }) => new Notification({ id }))
  Notification.getHistory = async () => snapshots
  await app.restore()
  snapshots[0].emit('click')
  shown[0].emit('click')
  assert.deepEqual(focused, [paneId])
  const next = fixture()
  const restored = new next.Notification({ id: shown[1].id })
  next.Notification.getHistory = async () => [restored]
  await next.app.restore()
  assert.equal(next.shown.length, 0)
  restored.emit('click')
  assert.deepEqual(next.focused, [paneId])
})

test('settings diagnostics verify the actual macOS receipt ID and surface native rejection', async () => {
  const { app, Notification, errors } = fixture()
  await assert.rejects(app.test('run'), /Unknown/)
  assert.match(await app.test('waiting'), /수신을 확인/)
  Notification.getHistory = async () => [{ id: 'some-other-notification' }]
  assert.match(await app.test('done'), /확인하지 못했어요/)
  Notification.prototype.show = function () { this.emit('failed', {}, 'permission denied') }
  assert.match(await app.test('done'), /표시하지 못/)
  assert.match(errors[0], /permission denied/)
  Notification.isSupported = () => false
  app.receive({ ...codex, state: 'done' })
  assert.match(errors[1], /알림을 사용할 수 없어요/)
})

test('short Codex turns and animated idle prompts finish once without a Stop hook', t => {
  const changes = []
  const activity = new AgentActivity(s => changes.push(s))
  let now = 0, seq = 0
  t.mock.method(Date, 'now', () => now)
  const render = (...lines) => activity.observe(++seq, () => ({ lines: lines.map(text => [{ text }]) }))
  render('Worked for 2s • 8:29 PM', '› Ask Codex to do anything')
  activity.input('hello\r')
  render('Worked for 2s • 8:29 PM', '› Ask Codex to do anything')
  now += 600
  render('Worked for <1s • 8:30 PM', '› Ask Codex to do anything')
  assert.deepEqual(changes, [])
  now += 600
  render('Worked for <1s • 8:30 PM', '› Ask Codex to do anything', 'usage updated')
  activity.signal('stop')
  activity.signal('seen')
  activity.signal('submit')
  render('Working (esc to interrupt)', '›')
  render('› 1. Yes, proceed (y)', '2. No (esc)', 'enter select · esc back')
  render('› 1. Yes, proceed (y)', '2. No (esc)', 'enter select · esc back')
  render('Working (esc to interrupt)', '›')
  render('Answer', '›')
  now += 600
  render('Answer', '›', 'first repaint')
  assert.equal(activity.state, 'running')
  now += 1000
  render('Answer', '›', 'second repaint')
  activity.signal('stop')
  assert.deepEqual(changes, ['done', 'idle', 'running', 'waiting', 'running', 'done'])
})

test('switching to a title-tracked agent keeps it running through repaints and streaming output', t => {
  const changes = []
  const activity = new AgentActivity(s => changes.push(s))
  let now = 0, seq = 0
  t.mock.method(Date, 'now', () => now)
  function draw(output, title) {
    const lines = [output, '─────', '❯', 'usage ' + seq].map(text => [{ text }])
    activity.observe(++seq, () => ({ lines }), title)
    now += 350
  }
  draw('• First update', 'running')
  draw('• First update')
  draw('• First update')
  draw('• First update')
  draw('• Next update')
  draw('• More output')
  draw('• Final answer')
  activity.signal('seen')
  assert.deepEqual(changes, ['running'])
  draw('• Final answer')
  draw('• Final answer')
  assert.deepEqual(changes, ['running', 'done'])
  activity.signal('seen')
  activity.signal('stop')
  draw('• Final answer', 'running')
  assert.deepEqual(changes, ['running', 'done', 'idle'])
})

test('fresh work, approvals and new answers supersede a pending idle prompt', t => {
  let now = 0, seq = 0
  t.mock.method(Date, 'now', () => now)
  const changes = []
  const activity = new AgentActivity(state => changes.push(state))
  const draw = (...lines) => activity.observe(++seq, () => ({ lines: lines.map(text => [{ text }]) }))
  const poll = () => activity.observe(seq, () => assert.fail('unchanged screen should not be reread'))
  const working = '• Working (4s • esc to interrupt)'
  draw(working, '›')
  draw('›')
  now += 3000
  draw(working, '›')
  now += 60000
  poll()
  assert.equal(activity.state, 'running')
  draw('›')
  draw('Enter to confirm · Esc to cancel')
  now += 60000
  poll()
  assert.equal(activity.state, 'waiting')
  draw(working, '›')
  draw('›')
  draw('• Final answer', '›')
  now += 500
  poll()
  assert.deepEqual(changes, ['running', 'waiting', 'running', 'done'])
})

test('a live spinner can correct a screen-only completion even after it was read', t => {
  const changes = []
  const activity = new AgentActivity(s => changes.push(s))
  let now = 0, seq = 0
  t.mock.method(Date, 'now', () => now)
  const render = (...lines) => activity.observe(++seq, () => ({ lines: lines.map(text => [{ text }]) }))
  render('Working (esc to interrupt)', '›')
  render('• Interim update', '›')
  now += 600
  render('• Interim update', '›')
  activity.signal('seen')
  render('Working (esc to interrupt)', '›')
  activity.signal('seen')
  assert.deepEqual(changes, ['running', 'done', 'idle', 'running'])
  activity.signal('stop')
  activity.signal('seen')
  render('Working (esc to interrupt)', '›')
  assert.equal(activity.state, 'idle')
})

test('a fresh working indicator clears hook-only waiting without a local Enter', () => {
  const changes = []
  const activity = new AgentActivity(s => changes.push(s))
  activity.signal('submit')
  activity.signal('permission')
  activity.observe(1, () => ({ lines: [[{ text: '• Working (3s • esc to interrupt)' }], [{ text: '›' }]] }))
  activity.signal('stop')
  assert.deepEqual(changes, ['running', 'waiting', 'running', 'done'])
})

test('only current controls count, including a timer above queued input and a fresh approval form', () => {
  const cue = (...lines) => screenCue({ lines: lines.map(text => [{ text }]) })
  const working = '• Working (2m 12s • esc to interrupt)'
  const approval = 'Press enter to confirm or esc to cancel'
  assert.equal(cue(approval, working, '›'), 'running')
  assert.equal(cue(working, '• Queued follow-up inputs', '  next', '›', '───', '  gpt', '  usage'), 'running')
  assert.equal(cue('◦ Reading files (27s)', '›'), 'running')
  assert.equal(cue(working, '• Answer', '›'), 'ready')
  assert.equal(cue('› 1. Yes, proceed (y)', '2. No (esc)', approval), 'waiting')
  assert.equal(cue('• Previous answer mentions Tab to add notes', '›'), 'ready')
  assert.equal(cue('› Press enter to confirm or esc to cancel'), 'ready')
  assert.equal(cue(working, 'Enter to submit all · Esc to cancel'), 'waiting')
  assert.equal(cue('■ Conversation interrupted', '›'), 'interrupted')
})

test('shell command markers span chunks and prompts do not leak command contents or fire on a blank line', t => {
  const { app, shown } = fixture()
  const shell = new ShellActivity(state => app.receive({ ...pane, event: 'shell.state', state }))
  const screen = new Screen(true)
  t.after(() => screen.dispose())
  let seq = 0
  function output(data) {
    screen.write(data)
    shell.output(data)
    shell.observe(++seq, () => screen.frame())
  }
  output('❯ \x1b[?2004h')
  shell.input('\r')
  output('\x1b[?2004l\r\n❯ \x1b[?2004h')
  shell.input('sleep 1\r')
  output('\x1b[?20')
  output('04l\r\nDone\r\n❯ \x1b[?2004h')
  shell.input('private command\r')
  output('\x1b[?2004l\r\nAllow? [Y/n] ')
  output('\x1b[0m')
  shell.input('n')
  output('n\r\n❯ \x1b[?2004h')
  shell.input('cancel\r')
  output('\x1b[?2004l')
  shell.input('\x03')
  output('\x1b[?2004h')
  output('\x1b]133;C\x07working\r\n\x1b]133;D;0\x1b')
  output('\\')
  assert.deepEqual(shown.map(n => n.title), ['터미널 작업 완료', '입력 또는 권한 승인 필요', '터미널 작업 완료', '터미널 작업 완료'])
  assert.ok(shown.every(n => n.body === 'Space · 2'))
})
