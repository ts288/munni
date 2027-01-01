const test = require('node:test')
const assert = require('node:assert/strict')
const { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { homedir, tmpdir } = require('node:os')
const { join } = require('node:path')
const { duplexPair, Readable } = require('node:stream')
const { setTimeout: delay } = require('node:timers/promises')
const pty = require('node-pty')
const runtime = require('../dist/runtime/runtime/paths')
const { createTerminalServer } = require('../dist/runtime/server/service')
const { SessionManager } = require('../dist/runtime/server/session-manager')
const { readMessages, sendMessage } = require('../dist/runtime/runtime/socket')
const { Screen } = require('../dist/runtime/runtime/screen')
const { cellWidth, cellHeight } = require('../dist/runtime/shared/terminal-metrics')
const { Screens } = require('../dist/runtime/main/screens')
const { ServerClient } = require('../dist/runtime/main/server-client')
const { createLinkedTask, linkTask } = require('../dist/runtime/shared/task-link')
const { request: cliRequest } = require('../dist/runtime/cli/common')
const { desktopMethods } = require('../dist/runtime/shared/protocol')

const { layoutCommand } = require('../dist/runtime/cli/layout')
const { sessionCommand } = require('../dist/runtime/cli/session')
const { taskCommand } = require('../dist/runtime/cli/task')
const { planCommand } = require('../dist/runtime/cli/plan')
const { sessionStart } = require('../dist/runtime/cli/resume')

// Simulated user actions use the same handshake as the Electron main process.
// Real CLI commands and negative checks stay on the unprivileged connection.
async function request(method, params) {
  if (!desktopMethods.has(method) && !(method === 'layout.snapshot' && params.watch) &&
      !['session.read', 'session.write', 'session.rename', 'session.kill'].includes(method))
    return cliRequest(method, params)
  const client = new ServerClient(() => {}, () => {})
  try {
    await client.connect(true)
    return await client.request(method, params)
  } finally { client.dispose() }
}

async function desktopSocket() {
  const socket = await runtime.connectSocket()
  const desktop = JSON.parse(readFileSync(runtime.runtimePaths().socket + '.desktop', 'utf8'))
  await new Promise(resolve => {
    readMessages(socket, message => { if (message.id === 0 && message.ok) resolve() })
    sendMessage(socket, { id: 0, method: 'server.info', params: { desktop } })
  })
  return socket
}

// Keep the real framing, handshake, handlers and stores. No user socket or login shell.
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'munni-service-')))
  const start = () => {
    const service = createTerminalServer(dir)
    service.server.address = () => join(dir, 'test.sock')
    service.server.emit('listening')
    return service
  }
  let service = start()
  const shells = []
  t.mock.method(pty, 'spawn', (_, args, options) => {
    const shell = {
      pid: 1 + shells.length, args, options, writes: [], resize() {},
      onData(fn) { this.output = fn }, onExit(fn) { this.exit = fn },
      write(data) { this.writes.push(data) },
    }
    shells.push(shell)
    return shell
  })
  t.mock.method(runtime, 'runtimePaths', () => ({ socket: join(dir, 'test.sock') }))
  t.mock.method(runtime, 'connectSocket', async () => {
    const [client, peer] = duplexPair()
    client.setTimeout = () => {}
    client.once('close', () => peer.destroy())
    service.server.emit('connection', peer)
    return client
  })
  const output = []
  const warnings = []
  t.mock.method(console, 'log', line => output.push(line))
  t.mock.method(console, 'error', line => warnings.push(line))
  // managedFixture opts in explicitly. A parent Munni window can export this flag.
  const keys = ['MUNNI_SESSION_ID', 'MUNNI_PANE_ID', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'MUNNI_CODEX_GROUP', 'MUNNI_CODEX_MANAGED']
  const original = { ...process.env }
  for (const key of keys) delete process.env[key]
  t.after(() => {
    for (const shell of shells) shell.exit({ exitCode: 1 })
    for (const key of keys) {
      if (original[key] === undefined) delete process.env[key]
      else process.env[key] = original[key]
    }
    rmSync(dir, { recursive: true, force: true })
  })
  function restart() {
    // Simulate PTY exit callbacks during shutdown without signaling fake PIDs.
    const stop = t.mock.method(SessionManager.prototype, 'stop', () => {
      for (const shell of shells) shell.exit({ exitCode: 0 })
    })
    try { service.shutdown() } finally { stop.mock.restore() }
    service = start()
  }
  return { dir, shells, warnings, restart, service, last: () => JSON.parse(output.at(-1)) }
}

test('reopening during passive reconnect starts one replacement only if the server is still absent', async t => {
  fixture(t)
  const client = new ServerClient(() => {}, () => {})
  t.after(() => client.dispose())
  const missing = async () => { throw Object.assign(new Error('missing socket'), { code: 'ENOENT' }) }
  runtime.connectSocket.mock.mockImplementationOnce(missing, 0)
  runtime.connectSocket.mock.mockImplementationOnce(missing, 1)
  const launch = t.mock.method(client, 'launch', () => () => undefined)
  const passive = client.connect(false)
  await delay(10)
  assert.equal(launch.mock.callCount(), 0)
  await Promise.all([passive, client.connect(true), client.connect(true)])
  assert.equal(client.status.status, 'connected')
  assert.equal(launch.mock.callCount(), 1)
})

test('reopening the app attaches to the same real PTY with its output and running job intact', async t => {
  const spawn = pty.spawn
  const { dir, shells } = fixture(t)
  let shell
  let exited = false
  pty.spawn.mock.mockImplementationOnce((_, args, options) => {
    shell = spawn('/bin/sh', ['-c', 'printf "still running"; read line; printf " received-%s" "$line"; read end'],
      { ...options, env: { PATH: '/usr/bin:/bin' } })
    shell.onExit(() => { exited = true })
    return shell
  })
  const { sessionId } = await request('tab.create', { cwd: dir })
  t.after(() => { if (!exited) shell.kill('SIGKILL') })
  const open = async () => {
    const client = new ServerClient(() => {}, event => {
      if (event.event === 'session.output') screens.output(event)
    })
    const screens = new Screens(client, () => {})
    t.after(() => { screens.clear(); client.dispose() })
    await client.connect(true)
    const snapshot = await client.request('layout.snapshot', { watch: true })
    await screens.attach(sessionId)
    return { client, screens, snapshot }
  }
  const before = await open()
  for (let i = 0; i < 100 && !(await request('session.read', { sessionId })).includes('still running'); i++) await delay(20)
  before.screens.clear()
  before.client.dispose()
  await request('session.write', { sessionId, data: 'away\r' })
  for (let i = 0; i < 100 && !(await request('session.read', { sessionId })).includes('received-away'); i++) await delay(20)
  const after = await open()
  assert.deepEqual(after.snapshot, before.snapshot)
  assert.equal(after.snapshot.sessions[0].pid, shell.pid)
  assert.equal(shells.length, 0)
  const text = after.screens.frame(sessionId).lines.flat().map(run => run.text).join('')
  assert.match(text, /still running/)
  assert.match(text, /received-away/)
  assert.equal(exited, false)
})

test('reattachment restores a long-running full-screen UI after the raw output limit, including input modes', async t => {
  const { dir, shells } = fixture(t)
  const { sessionId } = await request('tab.create', { cwd: dir })
  const shell = shells[0]
  const screens = new Screens({ request }, () => {})
  t.after(() => screens.clear())
  await request('session.resize', { sessionId, cols: 105, rows: 34, width: cellWidth, height: cellHeight })
  shell.output('\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[1;1H계속 실행 중')
  // Update one line in place until the first paint scrolls out of the byte log.
  for (let i = 0; i < 140; i++) shell.output(('\x1b[25;1H' + 'x'.repeat(80)).repeat(50))
  shell.output('\x1b[30;4H\x1b[34mlast update')
  assert.doesNotMatch(await request('session.read', { sessionId }), /계속 실행 중/)
  await screens.attach(sessionId)
  const frame = screens.frame(sessionId)
  assert.equal(frame.cursor, false)
  assert.equal(frame.y, 29)
  assert.equal(frame.x, 14)
  assert.match(frame.lines[0].map(run => run.text).join(''), /계속 실행 중/)
  assert.match(frame.lines[29].map(run => run.text).join(''), /last update/)
  assert.deepEqual(shell.writes, [])
  await screens.input(sessionId, { kind: 'key', code: 'Paste', text: 'ok', mods: 0 })
  assert.deepEqual(shell.writes, ['\x1b[200~ok\x1b[201~'])
})

test('new shells and resumed Codex sessions ignore the launcher’s NO_COLOR setting', async t => {
  const { dir, shells, restart } = fixture(t)
  const original = process.env.NO_COLOR
  t.after(() => {
    if (original === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = original
  })
  process.env.NO_COLOR = '1'
  const task = await request('task.create', { title: 'Colors', projectId: dir })
  const pane = await request('tab.create', { taskId: task.id })
  shells[0].process = 'codex'
  await hook(pane, 'codex', 'color-test', 'startup')
  restart()
  assert.match(shells[1].args.at(-1), /codex --no-daemon resume/)
  for (const { options: { env } } of shells) {
    assert.equal(Object.hasOwn(env, 'NO_COLOR'), false)
    assert.equal(env.COLORTERM, 'truecolor')
    assert.equal(env.TERM, 'xterm-256color')
  }
  assert.equal(process.env.NO_COLOR, '1')
})

test('server restart preserves layout but fresh shells without conversation IDs have no active Task', async t => {
  const { dir, shells, restart } = fixture(t)
  const subdir = join(dir, 'api')
  mkdirSync(subdir)
  const task = await request('task.create', { title: 'Feature', projectId: dir })
  const main = await request('tab.create', { taskId: task.id })
  const left = await request('pane.split', { target: { paneId: main.paneId }, direction: 'left', cwd: subdir })
  const page = await request('tab.addPage', { tabId: main.tabId, name: 'Tests' })
  const other = await request('tab.create', { cwd: dir, name: 'Docs' })
  shells[0].output('sensitive terminal output')
  shells[0].process = 'codex'
  await request('tab.rename', { tabId: main.tabId, name: 'Project' })
  await request('session.rename', { sessionId: main.sessionId, name: 'Main' })
  await request('task.detach', { taskId: task.id, sessionId: left.sessionId })
  const before = await request('layout.snapshot', {})
  const saved = readFileSync(join(dir, 'layout.json'), 'utf8')
  assert.doesNotMatch(saved, /sensitive terminal output|codex|"pid"|"shell"|"env"/)
  assert.ok(!saved.includes(main.sessionId))
  restart()
  const { sessions, tabs } = await request('layout.snapshot', {})
  assert.deepEqual(tabs.map(tab => [tab.id, tab.name]), [[main.tabId, 'Project'], [other.tabId, 'Docs']])
  assert.equal(tabs[0].taskId, null)
  assert.ok(sessions.every(s => !s.taskId))
  assert.equal((await request('workspace.list'))[0].id, task.id)
  assert.equal((await request('workspace.list'))[0].openTabId, undefined)
  assert.ok(shells.slice(4).every(shell => shell.args.join(' ') === '-l'))
  assert.equal(tabs[0].pages[0].id, before.tabs[0].pages[0].id)
  assert.equal(tabs[0].pages[0].direction, 'horizontal')
  assert.equal(tabs[0].pages[0].first.id, left.paneId)
  assert.equal(tabs[0].pages[0].second.id, main.paneId)
  assert.equal(tabs[0].pages[1].id, page.paneId)
  assert.equal(tabs[0].primarySessionId, tabs[0].pages[0].second.sessionId)
  assert.deepEqual(sessions.map(s => s.name), [left.name, 'Main', 'Tests', 'Docs'])
  assert.equal(sessions[0].initialCwd, subdir)
  assert.ok(sessions.every(s => !before.sessions.some(old => old.id === s.id)))
  assert.ok(shells.slice(4).every(s => s.writes.length === 0))
  await assert.rejects(request('session.read', { sessionId: main.sessionId }), /no longer exists/)
})

test('closed workspaces, detached panes, terminated sessions and exited shells stay out of restored layouts', async t => {
  const { dir, shells, restart } = fixture(t)
  const keep = await request('tab.create', { cwd: dir })
  const closed = await request('tab.create', { cwd: dir })
  const detached = await request('pane.split', { target: { paneId: keep.paneId }, direction: 'down' })
  const killed = await request('tab.addPage', { tabId: keep.tabId })
  await request('tab.addPage', { tabId: keep.tabId })
  await request('tab.close', { tabId: closed.tabId })
  await request('pane.close', { paneId: detached.paneId })
  shells[3].exit({ exitCode: 1 })
  await request('session.kill', { sessionId: killed.sessionId })
  shells[4].exit({ exitCode: 1 })
  restart()
  const { sessions, tabs } = await request('layout.snapshot', {})
  assert.deepEqual(sessions.map(s => s.paneId), [keep.paneId])
  assert.deepEqual(tabs.map(tab => tab.id), [keep.tabId])
  assert.equal(tabs[0].pages[0].kind, 'terminal')
  shells.at(-1).exit({ exitCode: 0 })
  restart()
  assert.deepEqual(await request('layout.snapshot', {}), { sessions: [], tabs: [] })
})

test('an invalid layout starts no partial sessions and a missing folder leaves other panes usable', async t => {
  const { dir, shells, restart } = fixture(t)
  const missing = join(dir, 'removed')
  mkdirSync(missing)
  const main = await request('tab.create', { cwd: missing })
  const other = await request('pane.split', { target: { paneId: main.paneId }, direction: 'down', cwd: dir })
  rmSync(missing, { recursive: true })
  restart()
  const { sessions, tabs } = await request('layout.snapshot', {})
  assert.equal(tabs[0].primarySessionId, sessions[0].id)
  assert.deepEqual(sessions.map(s => s.paneId), [other.paneId])
  const file = join(dir, 'layout.json')
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  saved.tabs.push(saved.tabs[0])
  writeFileSync(file, JSON.stringify(saved))
  const count = shells.length
  restart()
  assert.equal(shells.length, count)
  assert.deepEqual(await request('layout.snapshot', {}), { sessions: [], tabs: [] })
  assert.ok((await request('tab.create', { cwd: dir })).tabId)
})

test('agent detection follows the foreground job across changes and stops when the GUI disconnects', async t => {
  const { dir, shells } = fixture(t)
  const { tabId } = await request('tab.create', { cwd: dir, name: 'claude' })
  await request('tab.addPage', { tabId })
  await request('tab.addPage', { tabId })
  shells[0].process = '/bin/zsh'
  shells[0].output('codex and claude')
  shells[1].process = '/opt/bin/codex'
  shells[2].process = 'node'
  const socket = await desktopSocket()
  t.after(() => socket.destroy())
  const events = []
  readMessages(socket, message => events.push(message))
  const waitFor = async predicate => {
    for (let i = 0; i < 100 && !predicate(); i++) await delay(20)
    assert.ok(predicate())
  }
  sendMessage(socket, { id: 1, method: 'layout.snapshot', params: { watch: true } })
  await waitFor(() => events.length > 0)
  assert.deepEqual(events.shift().result.sessions.map(s => s.agent), [undefined, 'codex', undefined])
  shells[1].process = 'zsh'
  shells[2].process = 'claude'
  await waitFor(() => events.some(e => e.event === 'layout.changed'))
  assert.deepEqual((await request('layout.snapshot', {})).sessions.map(s => s.agent), [undefined, undefined, 'claude'])
  shells[2].exit({ exitCode: 1 })
  assert.equal((await request('layout.snapshot', {})).sessions[2].agent, undefined)
  socket.destroy()
  await delay(10)
  let probes = 0
  Object.defineProperty(shells[0], 'process', { get() { probes++; return 'zsh' } })
  await delay(550)
  assert.equal(probes, 0)
})

test('workspace numbers are reused independently of the first terminal name', async t => {
  const { dir, shells } = fixture(t)
  const first = await request('tab.create', { cwd: dir })
  const second = await request('tab.create', { cwd: dir })
  assert.deepEqual([first.name, second.name], ['1', '1'])
  shells[1].exit({ exitCode: 0 })
  const replacement = await request('tab.create', { cwd: dir })
  assert.equal(replacement.name, '1')
  assert.notEqual(replacement.sessionId, second.sessionId)
  assert.deepEqual((await request('tab.list', {})).map(tab => tab.name), ['Workspace 1', 'Workspace 2'])

  shells[0].exit({ exitCode: 0 })
  const next = await request('tab.create', { cwd: dir })
  assert.equal(next.name, '1')
  const { tabs, sessions } = await request('layout.snapshot', {})
  assert.deepEqual(tabs.map(tab => tab.name), ['Workspace 2', 'Workspace 1'])
  assert.deepEqual(sessions.map(session => session.name), ['1', '1'])
})

test('session names use the lowest free number within each workspace across restarts', async t => {
  const { dir, shells, restart } = fixture(t)
  const a = await request('tab.create', { cwd: dir })
  const b = await request('tab.create', { cwd: dir })
  const add = tab => request('tab.addPage', { tabId: tab.tabId })
  const names = async tab => (await request('pane.list', { tabId: tab.tabId })).map(p => p.name)
  const a2 = await add(a)
  await add(b)
  await request('pane.split', { target: { paneId: a2.paneId }, direction: 'right' })
  assert.deepEqual(await names(a), ['1', '2', '3'])
  assert.deepEqual(await names(b), ['1', '2'])
  shells[2].exit({ exitCode: 0 })
  assert.equal((await add(a)).name, '2')
  assert.deepEqual(await names(a), ['1', '3', '2'])
  assert.deepEqual(await names(b), ['1', '2'])
  restart()
  assert.equal((await add(b)).name, '3')
  assert.equal((await add(a)).name, '4')
})

test('page numbers belong to the workspace, survive split collapse and restart, and reuse gaps', async t => {
  const { dir, restart } = fixture(t)
  const a = await request('tab.create', { cwd: dir })
  const b = await request('tab.create', { cwd: dir })
  const pages = async tab => (await request('layout.snapshot', {})).tabs.find(t => t.id === tab.tabId).pages
  const names = async tab => (await pages(tab)).map(tree => tree.page.name)
  const first = (await pages(a))[0].page
  await request('pane.split', { target: { paneId: a.paneId }, direction: 'left' })
  const second = await request('tab.addPage', { tabId: a.tabId })
  await request('tab.addPage', { tabId: a.tabId })
  await request('tab.addPage', { tabId: b.tabId })
  assert.deepEqual(await names(a), ['1', '2', '3'])
  assert.deepEqual(await names(b), ['1', '2'])
  await request('pane.close', { paneId: a.paneId })
  assert.deepEqual((await pages(a))[0].page, first)
  await request('pane.close', { paneId: second.paneId })
  await request('tab.addPage', { tabId: a.tabId })
  assert.deepEqual(await names(a), ['1', '3', '2'])
  await request('page.rename', { tabId: a.tabId, pageId: first.id, name: 'Logs' })
  restart()
  assert.deepEqual((await pages(a))[0].page, { ...first, name: 'Logs' })
  await request('tab.addPage', { tabId: a.tabId })
  assert.deepEqual(await names(a), ['Logs', '3', '2', '1'])
  assert.deepEqual(await names(b), ['1', '2'])
})

test('legacy layouts receive one tab number per split group without changing the session names', async t => {
  const { dir, restart } = fixture(t)
  const main = await request('tab.create', { cwd: dir })
  const split = await request('pane.split', { target: { paneId: main.paneId }, direction: 'right', name: 'Logs' })
  await request('tab.addPage', { tabId: main.tabId })
  await request('tab.create', { cwd: dir })
  const file = join(dir, 'layout.json')
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  for (const tab of saved.tabs) for (const tree of tab.pages) delete tree.page
  writeFileSync(file, JSON.stringify(saved))
  restart()
  const { tabs, sessions } = await request('layout.snapshot', {})
  assert.deepEqual(tabs.map(tab => tab.pages.map(tree => tree.page.name)), [['1', '2'], ['1']])
  assert.equal(tabs[0].pages[0].second.id, split.paneId)
  assert.equal(sessions.find(session => session.paneId === split.paneId).name, 'Logs')
})

test('closing a split page checks the exact reviewed membership and ends only that group', async t => {
  const { dir } = fixture(t)
  const terminate = t.mock.method(SessionManager.prototype, 'terminate', () => {})
  const main = await request('tab.create', { cwd: dir })
  const { tabId } = main
  const child = await request('tab.addPage', { tabId })
  const pageId = (await request('layout.snapshot', {})).tabs[0].pages[1].page.id
  const other = await request('pane.split', { target: { paneId: child.paneId }, direction: 'down' })
  const ids = [child.sessionId, other.sessionId]
  await assert.rejects(request('page.close', { tabId, pageId, sessionIds: [child.sessionId] }), /changed/)
  await assert.rejects(request('page.close', { tabId, pageId, sessionIds: [main.sessionId, other.sessionId] }), /changed/)
  assert.equal(terminate.mock.callCount(), 0)
  await request('page.close', { tabId, pageId, sessionIds: ids })
  assert.equal(terminate.mock.callCount(), 2)
  const { sessions, tabs } = await request('layout.snapshot', {})
  assert.deepEqual(sessions.map(s => s.id), [main.sessionId])
  assert.equal(tabs[0].pages.length, 1)
})

test('notification focus restores a live saved workspace at its exact split without launching another shell', async t => {
  const { dir, shells } = fixture(t)
  const { id: taskId } = await request('task.create', { projectId: dir, title: 'Runtime' })
  const { tabId } = await request('tab.create', { taskId })
  const second = await request('tab.addPage', { tabId })
  const { paneId, sessionId } = await request('pane.split', { target: { paneId: second.paneId }, direction: 'right' })
  const before = (await request('layout.snapshot', {})).tabs[0].pages[1]
  await request('tab.close', { tabId })
  await request('tab.create', { cwd: dir })
  const events = []
  const client = new ServerClient(() => {}, event => { if (event.event === 'layout.focus') events.push(event) })
  t.after(() => client.dispose())
  await client.connect(true)
  await client.request('layout.snapshot', { watch: true })
  await assert.rejects(request('pane.focus', { paneId }), /closed/)
  assert.equal(await client.request('pane.focus', { paneId, reopen: true }), true)
  assert.deepEqual(events.map(e => [e.tabId, e.paneId]), [[tabId, paneId]])
  const restored = (await request('layout.snapshot', {})).tabs.find(t => t.id === tabId)
  assert.deepEqual(restored.pages[1], before)
  assert.equal(restored.pages[1].second.sessionId, sessionId)
  assert.equal(shells.length, 4)
  shells[2].exit({ exitCode: 0 })
  assert.equal(await client.request('pane.focus', { paneId, reopen: true }), false)
  assert.equal(events.length, 1)
})

test('closing a workspace releases its number and leaves other workspaces independent', async t => {
  const { dir, shells } = fixture(t)
  const main = await request('tab.create', { cwd: dir })
  const other = await request('tab.create', { cwd: dir })
  await request('tab.close', { tabId: other.tabId })
  const page = await request('tab.addPage', { tabId: main.tabId })
  assert.equal(page.name, '2')
  const reopened = await request('layout.openSession', { sessionId: other.sessionId })
  assert.equal(reopened.name, '1')
  assert.deepEqual((await request('tab.list', {})).map(tab => tab.name), ['Workspace 1', 'Workspace 2'])

  shells[1].exit({ exitCode: 0 })
  const split = await request('pane.split', { target: { paneId: main.paneId }, direction: 'right' })
  assert.equal(split.name, '3')
})

test('reopening a detached pane avoids a number reused while it was closed', async t => {
  const { dir } = fixture(t)
  const { tabId } = await request('tab.create', { cwd: dir })
  const old = await request('tab.addPage', { tabId })
  await request('pane.close', { paneId: old.paneId })
  assert.equal((await request('tab.addPage', { tabId })).name, '2')
  const reopened = await request('layout.openSession', { sessionId: old.sessionId, tabId })
  assert.equal(reopened.name, '3')
  assert.equal(reopened.sessionId, old.sessionId)
})

test('automatic numbering respects custom names and renames', async t => {
  const { dir } = fixture(t)
  const named = await request('tab.create', { cwd: dir, name: 'API' })
  assert.equal(named.name, 'API')
  const first = await request('tab.create', { cwd: dir })
  assert.equal(first.name, '1')
  await request('tab.rename', { tabId: first.tabId, name: 'Workspace 2' })
  await request('session.rename', { sessionId: first.sessionId, name: '2' })
  await request('tab.create', { cwd: dir })
  await request('tab.create', { cwd: dir })
  const { tabs, sessions } = await request('layout.snapshot', {})
  assert.deepEqual(tabs.map(tab => tab.name), ['API', 'Workspace 2', 'Workspace 1', 'Workspace 3'])
  assert.deepEqual(sessions.map(session => session.name), ['API', '2', '1', '1'])
  assert.equal((await request('tab.addPage', { tabId: first.tabId })).name, '1')
  assert.equal((await request('tab.addPage', { tabId: first.tabId })).name, '3')
  assert.equal((await request('tab.addPage', { tabId: named.tabId })).name, '1')
})

test('parent and child panes share a workspace, split inheritance follows the target, new workspaces are independent', async t => {
  const { dir, last, shells } = fixture(t)
  const worktree = join(dir, 'api')
  mkdirSync(worktree)
  const parent = await request('task.create', { title: 'Feature', projectId: dir })
  const child = await request('task.create', { title: 'API', parentTaskId: parent.id, workingDirectory: worktree })
  const main = await request('tab.create', { taskId: parent.id })
  process.env.MUNNI_SESSION_ID = main.sessionId
  await layoutCommand('pane', 'split', ['--current', '--direction', 'left', '--json', '--task', child.id])
  const api = last()
  assert.equal(api.tabId, main.tabId)
  assert.equal(api.taskId, child.id)
  assert.equal(shells[1].options.cwd, worktree)
  assert.equal(shells[1].options.env.MUNNI_TASK_ID, child.id)
  const sibling = await request('pane.split', { target: { paneId: api.paneId }, direction: 'down' })
  assert.equal(sibling.taskId, child.id)
  const page = await request('tab.addPage', { tabId: main.tabId })
  assert.equal(page.taskId, parent.id)
  assert.equal((await request('tab.list', { taskId: child.id }))[0].taskId, parent.id)
  const panes = await request('pane.list', { tabId: main.tabId })
  assert.deepEqual(panes.map(p => p.taskId), [child.id, child.id, parent.id, parent.id])
  assert.equal((await request('layout.snapshot', {})).tabs.length, 1)
  await layoutCommand('tab', 'create', ['--json'])
  assert.equal(last().taskId, null)
  assert.equal(shells.at(-1).options.cwd, process.cwd())
})

test('a standalone child keeps its own default, closing the primary view selects a remaining terminal', async t => {
  const { dir, shells, last } = fixture(t)
  const worktree = join(dir, 'api')
  mkdirSync(worktree)
  const parent = await request('task.create', { title: 'Feature', projectId: dir })
  const child = await request('task.create', { title: 'API', parentTaskId: parent.id, workingDirectory: worktree })
  await sessionCommand('create', ['--task', child.id, '--json'])
  const { id: sessionId, paneId } = last()
  const { tabId } = await request('pane.current', { sessionId })
  assert.equal((await request('tab.list', {}))[0].taskId, child.id)
  const other = await request('pane.split', { target: { paneId }, direction: 'left', taskId: parent.id })
  assert.equal((await request('tab.addPage', { tabId })).taskId, child.id)
  assert.equal(shells.at(-1).options.cwd, worktree)
  await request('pane.close', { paneId })
  const { tabs } = await request('layout.snapshot', {})
  assert.equal(tabs[0].primarySessionId, other.sessionId)
  assert.equal((await request('tab.addPage', { tabId })).taskId, parent.id)
  assert.equal(shells.at(-1).options.cwd, dir)
})

test('attachment preserves placement and startup directory, closed views keep a live identity', async t => {
  const { dir, warnings, last } = fixture(t)
  const parent = await request('task.create', { title: 'Parent', projectId: dir })
  const child = await request('task.create', { title: 'Child', parentTaskId: parent.id })
  const main = await request('tab.create', { taskId: parent.id })
  const pane = await request('pane.split', { target: { paneId: main.paneId }, direction: 'right', cwd: process.cwd() })
  const { sessionId, paneId } = pane
  process.env.MUNNI_SESSION_ID = sessionId
  await taskCommand('attach', [child.id, sessionId])
  await layoutCommand('pane', 'current', ['--json'])
  assert.deepEqual(last(), { ...pane, taskId: child.id, initialCwd: process.cwd(), callerCwd: process.cwd(), taskCwd: dir })
  assert.match(warnings.at(-1), /differs from Task directory/)
  assert.equal((await request('pane.current', { sessionId: main.sessionId })).taskId, parent.id)
  await request('pane.close', { paneId })
  const detached = await request('pane.current', { sessionId })
  assert.equal(detached.tabId, null)
  assert.equal(detached.taskId, child.id)
  assert.equal(detached.paneId, paneId)
  await assert.rejects(request('pane.split', { target: { sessionId }, direction: 'up' }), /closed/)
  const reopened = await request('layout.openSession', { sessionId, tabId: main.tabId })
  assert.equal(reopened.tabId, main.tabId)
  assert.equal(reopened.paneId, paneId)
  await request('task.detach', { taskId: child.id, sessionId })
  assert.equal((await request('pane.current', { sessionId })).taskId, null)
  await request('tab.close', { tabId: main.tabId })
  assert.equal((await request('pane.current', { sessionId })).tabId, null)
})

test('a missing terminal ID cannot orphan a plan or silently select the only open pane', async t => {
  const { dir, last } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const args = ['--current', '--project', dir, '--title', 'Restore progress', '--json']
  await assert.rejects(taskCommand('create', args), /Cannot identify/)
  assert.deepEqual(await request('task.list', {}), [])
  process.env.MUNNI_PANE_ID = pane.paneId
  await taskCommand('create', args)
  const task = last()
  assert.equal((await request('tab.list', {}))[0].taskId, task.id)
  await assert.rejects(taskCommand('create', args), /already linked/)
  process.env.MUNNI_SESSION_ID = pane.sessionId
  process.env.MUNNI_PANE_ID = 'wrong-pane'
  await assert.rejects(layoutCommand('pane', 'current', ['--json']), /mismatch/)
  delete process.env.MUNNI_PANE_ID
  await request('tab.close', { tabId: pane.tabId })
  await assert.rejects(taskCommand('create', args), /no open workspace/)
  assert.equal((await request('task.list', {})).length, 1)
})

test('Codex without inherited munni variables pairs only to the confirmed foreground pane, then publishes a visible draft', async t => {
  const { dir, last, shells } = fixture(t)
  const other = await request('tab.create', { cwd: dir })
  const target = await request('tab.create', { cwd: dir })
  shells[0].process = 'claude'
  shells[1].process = 'codex'
  process.env.CODEX_THREAD_ID = 'thread-1'
  await assert.rejects(layoutCommand('pane', 'current', ['--json']), /not paired/)
  await layoutCommand('pane', 'pair', ['--json'])
  const { code } = last()
  const pending = (await request('layout.snapshot', { watch: true })).pairing
  assert.equal(pending.length, 1)
  assert.equal(pending[0].code, code)
  assert.equal(pending[0].conversationId, undefined)
  await assert.rejects(request('agent.accept', { link: other, code }), /matching agent/)
  await request('agent.accept', { link: target, code })
  await assert.rejects(request('agent.accept', { link: target, code }), /expired/)
  await layoutCommand('pane', 'current', ['--json'])
  assert.equal(last().sessionId, target.sessionId)
  await taskCommand('create', ['--current', '--project', dir, '--title', 'Stellaris status', '--json'])
  const taskId = last().id
  const file = join(dir, 'restore.json')
  writeFileSync(file, JSON.stringify({ goal: 'Restore', approach: 'Reconnect widget', prs: [], tests: [] }))
  await planCommand('update', [taskId, '--file', file, '--current', '--json'])
  assert.equal(last().revision, 1)
  const work = await request('work.show', { taskId })
  assert.equal(work.nodes[0].planStatus, 'draft')
  const tabs = await request('tab.list', {})
  assert.deepEqual(tabs.map(tab => tab.taskId), [null, taskId])
  await contextCommand('add', [taskId, '--kind', 'discussion', '--summary', 'Original request', '--json'])
  assert.equal(last().sessionId, target.sessionId)
  process.env.MUNNI_SESSION_ID = other.sessionId
  await assert.rejects(layoutCommand('pane', 'current', ['--json']), /different terminals/)
  delete process.env.MUNNI_SESSION_ID
  shells[1].process = 'zsh'
  await assert.rejects(layoutCommand('pane', 'current', ['--json']), /not paired/)
})

test('a session hook binds the correct provider and a new conversation invalidates the prior link', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  shells[0].process = 'claude'
  const claude = { provider: 'claude', conversationId: 'abc' }
  await request('agent.bind', { ...pane, ...claude })
  const second = await request('tab.create', { cwd: dir })
  shells[1].process = 'claude'
  await assert.rejects(request('agent.bind', { ...second, ...claude }), /different live terminal/)
  assert.equal((await request('agent.lookup', claude)).sessionId, pane.sessionId)
  assert.equal(await request('agent.lookup', { ...claude, provider: 'codex' }), null)
  await request('agent.bind', { ...pane, ...claude, conversationId: 'other' })
  assert.equal(await request('agent.lookup', claude), null)
})

function hook(pane, provider, session_id, source, extra = {}) {
  process.env.MUNNI_SESSION_ID = pane.sessionId
  process.env.MUNNI_PANE_ID = pane.paneId
  return sessionStart(provider, Readable.from([Buffer.from(JSON.stringify({
    hook_event_name: 'SessionStart', session_id, source, transcript_path: '/sensitive/private/file', ...extra,
  }))]))
}

async function workspaceFixture(t) {
  const f = fixture(t)
  const { dir, shells } = f
  const root = await request('task.create', { title: 'Ship', projectId: dir })
  const child = await request('task.create', { title: 'UI', parentTaskId: root.id })
  const main = await request('tab.create', { taskId: root.id, name: 'Main' })
  await request('tab.rename', { tabId: main.tabId, name: 'Ship app' })
  const worker = await request('pane.split', {
    target: { paneId: main.paneId }, taskId: child.id, name: 'Frontend', direction: 'left',
  })
  const shell = await request('tab.addPage', { tabId: main.tabId, name: 'Logs' })
  shells[0].process = 'codex'
  shells[1].process = 'claude'
  shells[2].process = 'zsh'
  const path = join(dir, 'app')
  mkdirSync(path)
  await request('agent.bind', { ...main, source: 'startup', provider: 'codex', conversationId: 'thread-a', cwd: path })
  await request('task.attach', { taskId: root.id, sessionId: main.sessionId })
  await hook(worker, 'claude', 'thread-b', 'startup')
  await request('work.add', { taskId: child.id, kind: 'decision', summary: 'Use V2' })
  shells[0].output('do not persist history')
  const close = () => request('tab.close', { tabId: main.tabId })
  const open = () => request('workspace.open', { taskId: root.id })
  return { ...f, root, child, main, worker, shell, close, open, path }
}

test('worker reports require a linked managed worker and never write into a local terminal', async t => {
  const { main, worker, shells } = await workspaceFixture(t)
  await assert.rejects(sessionCommand('send', [main.sessionId, '--enter', 'report']), /plan report/)
  await assert.rejects(planCommand('report', ['message']), /--key/)
  await assert.rejects(planCommand('report', ['message', '--key', 'r1']), /managed Codex worker/)
  await assert.rejects(cliRequest('plan.report', { ...worker, key: 'r1', text: 'wrong' }), /managed Codex worker/)
  assert.ok(shells.every(s => !s.writes.length))
})

test('report journal keeps legacy history, stable receipts and delivery across restarts and refuses corrupt storage', t => {
  const { InboxStore } = require('../dist/runtime/server/inbox-store')
  const { dir } = fixture(t)
  const file = join(dir, 'inbox.json')
  const old = { fromTaskId: 'child', fromSessionId: 'w', toTaskId: 'main', text: 'legacy', at: 42, id: 1 }
  writeFileSync(file, JSON.stringify({ cursor: 2, messages: [old, { ...old, id: 2, ackedAt: 50 }] }))
  const input = { ...old, key: 'result', mainThreadId: 'main-thread', text: 'summary' }
  const store = new InboxStore(file)
  assert.equal(store.pendingTasks().size, 0)
  assert.deepEqual(store.append(input), { id: 3, created: true })
  assert.deepEqual(store.append(input), { id: 3, created: false })
  assert.throws(() => store.append({ ...input, mainThreadId: 'different' }), /owner/)
  assert.throws(() => store.append({ ...input, text: '한'.repeat(2731) }), /8 KiB/)
  assert.throws(() => store.append({ ...input, key: ' ' }), /key/)
  assert.throws(() => store.append({ ...input, text: '   ' }), /nonempty/)
  assert.deepEqual(store.batch('main', 'wrong-thread'), [])
  const attempt = require('node:crypto').randomUUID()
  store.mark([3], attempt)
  store.append({ ...input, key: 'result-2' })
  const restored = new InboxStore(file)
  assert.deepEqual(restored.batch('main', 'main-thread').map(m => m.id), [3])
  restored.mark([3], attempt, true)
  assert.deepEqual(new InboxStore(file).batch('main', 'main-thread').map(m => m.id), [4])
  assert.deepEqual(JSON.parse(readFileSync(file)).messages[0], old)
  restored.remove('child')
  assert.equal(new InboxStore(file).pendingTasks().size, 0)
  writeFileSync(file, 'truncated')
  const broken = new InboxStore(file)
  assert.throws(() => broken.append(input), /Cannot load inbox/)
  assert.throws(() => broken.batch('main', 'main-thread'), /Cannot load inbox/)
  assert.equal(readFileSync(file, 'utf8'), 'truncated')
})

test('server stop with an open workspace resumes main and worker only after their own SessionStart', async t => {
  const { dir, path, root, child, main, worker, shells, restart } = await workspaceFixture(t)
  const snapshot = await request('layout.snapshot', {})
  assert.equal(snapshot.sessions.find(s => s.id === main.sessionId).agentCwd, path)
  assert.equal(snapshot.sessions.find(s => s.id === worker.sessionId).agentCwd, undefined)
  const record = readFileSync(join(dir, 'layout.json'), 'utf8')
  assert.doesNotMatch(record, /do not persist|sessionId|pid|SHELL|command/)
  const split = JSON.parse(record).tabs[0].pages[0]
  assert.equal(split.first.agent.provider, 'claude')
  assert.equal(split.first.agent.conversationId, 'thread-b')
  assert.equal(split.second.agent.conversationId, 'thread-a')
  assert.equal(split.second.agent.cwd, path)
  assert.equal(JSON.parse(record).tabs[0].pages[1].agent, undefined)
  restart()
  const panes = await request('pane.list', { tabId: main.tabId })
  const [front, back, logs] = panes
  assert.equal(front.paneId, worker.paneId)
  assert.equal(back.paneId, main.paneId)
  assert.notEqual(back.sessionId, main.sessionId)
  assert.ok(panes.every(pane => pane.taskId === null))
  assert.equal(shells.length, 6)
  assert.match(shells[3].args.at(-1), /^claude --resume 'thread-b'\n/)
  assert.match(shells[4].args.at(-1), /^codex --no-daemon resume 'thread-a'\n/)
  assert.equal(shells[4].options.cwd, path)
  assert.deepEqual(shells[5].args, ['-l'])
  shells[4].process = 'codex'
  await hook(back, 'codex', 'thread-a', 'resume')
  assert.equal((await request('pane.current', back)).taskId, root.id)
  assert.equal((await request('pane.current', front)).taskId, null)
  shells[3].process = 'claude'
  await hook(front, 'claude', 'thread-b', 'resume')
  assert.equal((await request('pane.current', front)).taskId, child.id)
  assert.equal((await request('pane.current', logs)).taskId, null)
  assert.equal((await request('workspace.list'))[0].openTabId, main.tabId)
  assert.ok((await request('work.show', { taskId: child.id })).events.some(e => e.summary === 'Use V2'))
  assert.ok(shells.every(s => s.writes.length === 0))
})

const writer = require('../dist/runtime/runtime/codex-writer')
const lockScreen = '\x1b[2J\x1b[H🔒  This conversation is open in another app             r to retry\r\n' +
  '      Close it there and press R to continue here.\r\n\r\n' +
  'r retry   f fork   ←/esc command center   ⌃c/q exit   ⌃t transcript'
const codexInput = '\x1b[2J\x1b[H› Ask Codex to do anything\r\n  GPT-6.3'

function useTemporaryLock(t, dir) {
  const lock = join(dir, 'thread-a.lock')
  t.mock.method(writer, 'writerLock', id => {
    assert.equal(id, 'thread-a')
    return lock
  })
  writeFileSync(lock, '')
  return lock
}

test('a pending resume survives sibling hooks, re-selection and a second restart without publishing an unverified Task', async t => {
  const { dir, root, main, shells, restart, open } = await workspaceFixture(t)
  restart()
  const [front, back] = await request('pane.list', { tabId: main.tabId })
  assert.equal((await open()).restored, false)
  assert.equal(shells.length, 6)
  shells[3].process = 'claude'
  await hook(front, 'claude', 'thread-b', 'resume')
  await request('tab.rename', { tabId: main.tabId, name: 'During resume' })
  const saved = JSON.parse(readFileSync(join(dir, 'layout.json'), 'utf8')).tabs[0].pages[0]
  assert.equal(saved.second.agent.conversationId, 'thread-a')
  assert.equal(saved.second.taskId, root.id)
  assert.equal((await request('pane.current', back)).taskId, null)
  restart()
  assert.equal(shells.length, 9)
  assert.match(shells[7].args.at(-1), /^codex --no-daemon resume 'thread-a'/)
})

test('Codex retries once after lock release and links the exact live writer even when SessionStart was missed', async t => {
  const { dir, main, root, shells, restart, open, path } = await workspaceFixture(t)
  const lock = useTemporaryLock(t, dir)
  const check = t.mock.method(writer, 'codexOwnsThread', async (pid, id) => pid === shells[4].pid && id === 'thread-a')
  restart()
  const [, back] = await request('pane.list', { tabId: main.tabId })
  const codex = shells[4]
  codex.process = 'codex'
  codex.output(lockScreen)
  const refresh = () => request('layout.snapshot', {})
  await refresh()
  assert.deepEqual(codex.writes, [])
  assert.ok(existsSync(lock))
  assert.equal((await open()).tabId, main.tabId)
  rmSync(lock)
  await refresh()
  await refresh()
  codex.output(lockScreen)
  await refresh()
  assert.deepEqual(codex.writes, ['r'])
  assert.equal(check.mock.callCount(), 0)
  assert.equal((await request('pane.current', back)).taskId, null)
  codex.output(codexInput)
  await refresh()
  assert.equal(check.mock.callCount(), 1)
  const pane = await request('agent.lookup', { provider: 'codex', conversationId: 'thread-a' })
  assert.equal(pane.sessionId, back.sessionId)
  assert.equal(pane.taskId, root.id)
  assert.equal((await refresh()).sessions.find(s => s.id === back.sessionId).agentCwd, path)
  assert.equal(shells.length, 6)
})

test('no auto input to manual sessions, normal prompts, or after a user key, and no link for a different writer', async t => {
  const { dir, shells, main, restart } = await workspaceFixture(t)
  const lock = useTemporaryLock(t, dir)
  t.mock.method(writer, 'codexOwnsThread', async () => false)
  restart()
  const [, back] = await request('pane.list', { tabId: main.tabId })
  const refresh = () => request('layout.snapshot', {})
  const codex = shells[4]
  codex.process = shells[5].process = 'codex'
  codex.output(lockScreen)
  shells[5].output(lockScreen)
  await refresh()
  await request('session.write', { sessionId: back.sessionId, data: 'r' })
  rmSync(lock)
  await refresh()
  assert.deepEqual(codex.writes, ['r'])
  assert.deepEqual(shells[5].writes, [])
  codex.output(lockScreen + '\r\n› Ask Codex to do anything')
  await refresh()
  assert.equal((await request('pane.current', back)).taskId, null)
  assert.deepEqual(codex.writes, ['r'])
  codex.process = 'zsh'
  await refresh()
  codex.process = 'codex'
  codex.output(lockScreen)
  await refresh()
  assert.deepEqual(codex.writes, ['r'])
})

test('a hook that arrives during the local writer check wins over the old conversation', async t => {
  const { shells, main, restart } = await workspaceFixture(t)
  const waiting = Promise.withResolvers()
  const check = t.mock.method(writer, 'codexOwnsThread', () => waiting.promise)
  restart()
  const [, back] = await request('pane.list', { tabId: main.tabId })
  shells[4].process = 'codex'
  shells[4].output(codexInput)
  await request('layout.snapshot', {})
  assert.equal(check.mock.callCount(), 1)
  await hook(back, 'codex', 'new-thread', 'startup')
  waiting.resolve(true)
  await delay(0)
  assert.equal((await request('pane.current', back)).taskId, null)
  assert.equal(await request('agent.lookup', { provider: 'codex', conversationId: 'thread-a' }), null)
})

test('writer proof requires one exact Codex thread and a shared terminal, never a daemon or another TTY', async () => {
  const path = writer.writerLock('thread-a')
  const owner = 'p77\nccodex\nf42\nn' + path + '\n'
  const tty = 'p35\nf0\nn/dev/ttys001\np77\nf0\nn/dev/ttys001\n'
  const verify = (first, second) => writer.codexOwnsThread(35, 'thread-a', async args => args[0] === '-p' ? second : first)
  assert.equal(await verify(owner, tty), true)
  assert.equal(await verify(owner + owner, tty), false)
  assert.equal(await verify(owner.replace('thread-a', 'thread-b'), tty), false)
  assert.equal(await verify(owner.replace('codex\n', 'other\n'), tty), false)
  assert.equal(await verify(owner, tty.replace('001', '002')), false)
  assert.equal(await verify(owner, tty.replaceAll('ttys001', 'null')), false)
  assert.equal(await verify(owner, 'p77\nf0\nn/dev/ttys001\n'), false)
  assert.equal(await writer.codexOwnsThread(35, '../invalid', async () => owner), false)
  assert.equal(await writer.codexOwnsThread(35, 'thread-a', async () => { throw Error('lsof unavailable') }), false)
})

test('pane recover uses the saved pair and refuses a different terminal, then preserves the link on disk', async t => {
  const { dir, main, root, shells, restart } = await workspaceFixture(t)
  const previous = process.env.MUNNI_RUNTIME_DIR
  process.env.MUNNI_RUNTIME_DIR = dir
  t.after(() => {
    if (previous === undefined) delete process.env.MUNNI_RUNTIME_DIR
    else process.env.MUNNI_RUNTIME_DIR = previous
  })
  restart()
  const [front, back] = await request('pane.list', { tabId: main.tabId })
  const recover = id => layoutCommand('pane', 'recover', [id, '--json'])
  const check = t.mock.method(writer, 'codexOwnsThread', async () => false)
  shells[4].process = 'codex'
  await assert.rejects(recover(front.sessionId), /No matching saved/)
  await assert.rejects(recover(back.sessionId), /Cannot confirm/)
  assert.equal((await request('pane.current', back)).taskId, null)
  check.mock.mockImplementation(async () => true)
  await recover(back.sessionId)
  await assert.rejects(recover(back.sessionId), /unlinked/)
  assert.equal((await request('pane.current', back)).taskId, root.id)
  assert.equal(JSON.parse(readFileSync(join(dir, 'layout.json'), 'utf8')).tabs[0].pages[0].second.agent.conversationId, 'thread-a')
  assert.ok(shells.every(s => !s.writes.length))
})

test('an agent that exited while the GUI was away is not launched again on server restart', async t => {
  const { main, shells, restart } = await workspaceFixture(t)
  shells[0].process = 'zsh'
  restart()
  assert.deepEqual(shells[4].args, ['-l'])
  const pane = (await request('pane.list', { tabId: main.tabId })).find(p => p.paneId === main.paneId)
  assert.equal(pane.taskId, null)
  assert.match(shells[3].args.at(-1), /^claude --resume/)
})

test('cold restore rejects stale links and cannot infer a missing ID from a matching Task', async t => {
  const { dir, root, child, restart, shells } = await workspaceFixture(t)
  const file = join(dir, 'conversation-links.json')
  const links = JSON.parse(readFileSync(file, 'utf8'))
  links.links.find(l => l.taskId === root.id).taskId = child.id
  writeFileSync(file, JSON.stringify(links))
  restart()
  assert.match(shells[3].args.at(-1), /^claude --resume/)
  assert.deepEqual(shells[4].args, ['-l'])
  assert.deepEqual(shells[5].args, ['-l'])
  assert.ok((await request('pane.list', {})).every(pane => pane.taskId === null))
})

test('duplicate pane metadata cannot auto-launch the same conversation twice', async t => {
  const { dir, restart, shells } = await workspaceFixture(t)
  const file = join(dir, 'layout.json')
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  const pages = saved.tabs[0].pages
  pages[1].agent = pages[0].second.agent
  writeFileSync(file, JSON.stringify(saved))
  restart()
  assert.equal(shells.filter(shell => shell.args.join(' ').includes('thread-a')).length, 1)
  assert.deepEqual(shells[5].args, ['-l'])
})

test('saved workspaces list only roots, switch to open tabs and reattach every surviving pane without input', async t => {
  const { root, main, worker, close, open, shells, dir } = await workspaceFixture(t)
  const other = await request('tab.create', { cwd: dir })
  const before = await request('layout.snapshot', {})
  const list = await request('workspace.list')
  assert.deepEqual(list.map(item => [item.id, item.openTabId]), [[root.id, main.tabId]])
  assert.equal((await open()).restored, false)
  assert.equal(shells.length, 4)
  await close()
  assert.equal((await request('workspace.list'))[0].openTabId, undefined)
  assert.equal((await request('pane.current', worker)).tabId, null)
  const record = readFileSync(join(dir, 'closed-workspaces', root.id + '.json'), 'utf8')
  assert.doesNotMatch(record, /do not persist|sessionId|pid|SHELL|command/)
  const result = await Promise.all([open(), open()])
  assert.equal(result.filter(r => r.restored).length, 1)
  assert.ok(result.every(r => r.tabId === main.tabId))
  const after = await request('layout.snapshot', {})
  assert.deepEqual(after.tabs, [before.tabs[1], before.tabs[0]])
  assert.equal(after.tabs[0].primarySessionId, other.sessionId)
  assert.equal(after.tabs[0].taskId, null)
  assert.equal(shells.length, 4)
  assert.ok(shells.every(shell => !shell.writes.length))
  assert.equal((await request('session.read', main)), 'do not persist history')
})

test('selecting a closed workspace after server restart resumes exactly its main and worker conversations', async t => {
  const { main, root, worker, child, shell, restart, close, open, shells, path } = await workspaceFixture(t)
  await close()
  restart()
  assert.deepEqual(await request('layout.snapshot', {}), { sessions: [], tabs: [] })
  assert.equal(shells.length, 3)
  const state = await request('work.show', { taskId: root.id })
  assert.deepEqual(await open(), { tabId: main.tabId, restored: true, warnings: [] })
  const snapshot = await request('layout.snapshot', {})
  const tab = snapshot.tabs[0]
  assert.equal(tab.name, 'Ship app')
  assert.equal(tab.pages[0].first.id, worker.paneId)
  assert.equal(tab.pages[0].second.id, main.paneId)
  assert.equal(tab.pages[1].id, shell.paneId)
  assert.equal(tab.primarySessionId, tab.pages[0].second.sessionId)
  assert.equal(shells.length, 6)
  const [frontend, backend, logs] = shells.slice(3)
  assert.equal(frontend.options.env.MUNNI_TASK_ID, child.id)
  assert.match(frontend.args.at(-1), /^claude --resume 'thread-b'\n/)
  assert.equal(backend.options.env.MUNNI_TASK_ID, root.id)
  assert.equal(backend.options.cwd, path)
  assert.match(backend.args.at(-1), /^codex --no-daemon resume 'thread-a'\n/)
  assert.deepEqual(logs.args, ['-l'])
  assert.ok(shells.every(s => !s.writes.length))
  assert.deepEqual(await request('work.show', { taskId: child.id }), state)
  assert.equal((await open()).restored, false)
  assert.equal(shells.length, 6)
})

test('a mixed workspace only launches the conversation whose terminal has ended', async t => {
  const { close, open, main, worker, shells } = await workspaceFixture(t)
  await close()
  shells[1].exit({ exitCode: 0 })
  await open()
  const { tabs } = await request('layout.snapshot', {})
  assert.equal(tabs[0].primarySessionId, main.sessionId)
  assert.notEqual(tabs[0].pages[0].first.sessionId, worker.sessionId)
  assert.equal(shells.length, 4)
  assert.match(shells[3].args.at(-1), /^claude --resume 'thread-b'/)
  assert.ok(shells.every(s => !s.writes.length))
})

test('detached agent selection restores the entire closed workspace without changing the current one', async t => {
  const { main, worker, shell, dir, close, shells } = await workspaceFixture(t)
  await close()
  const other = await request('tab.create', { cwd: dir })
  const selected = await request('layout.openSession', { sessionId: worker.sessionId, tabId: other.tabId })
  assert.equal(selected.tabId, main.tabId)
  assert.equal((await request('pane.current', shell)).tabId, main.tabId)
  assert.equal((await request('pane.current', main)).tabId, main.tabId)
  assert.equal((await request('tab.list', {}))[0].panes.length, 1)
  assert.equal(shells.length, 4)
})

test('a former agent shell running another job is retained without receiving resume input', async t => {
  const { shells, main, close, open } = await workspaceFixture(t)
  await close()
  shells[0].process = 'node'
  await open()
  assert.equal((await request('pane.current', main)).tabId, main.tabId)
  assert.equal(shells.length, 4)
  assert.match(shells[3].args.at(-1), /^codex --no-daemon resume 'thread-a'/)
  assert.ok(shells.every(s => !s.writes.length))
})

test('real interactive zsh delivers only resume arguments to isolated provider stand-ins', {
  skip: !existsSync('/bin/zsh'), timeout: 8000,
}, async t => {
  const spawn = pty.spawn
  const { dir, close, restart, open, shells } = await workspaceFixture(t)
  await close()
  restart()
  await open()
  for (const bin of ['claude', 'codex', 'done']) {
    const body = bin === 'done' ? 'exit 0' : 'printf "%s\\n" "$@" > "$HOME/' + bin + '.args"'
    writeFileSync(join(dir, bin), '#!/bin/sh\n' + body + '\n', { mode: 0o700 })
  }
  for (const { args, options } of shells.slice(3, 5)) {
    const term = spawn('/bin/zsh', ['-f', ...args], { cwd: options.cwd,
      env: { PATH: dir + ':/usr/bin:/bin', HOME: dir, ZDOTDIR: dir, SHELL: join(dir, 'done'), TERM: 'xterm' } })
    const result = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { term.kill(); reject(new Error('Test CLI did not exit')) }, 2500)
      term.onExit(status => { clearTimeout(timeout); resolve(status) })
    })
    assert.equal(result.exitCode, 0)
  }
  assert.equal(readFileSync(join(dir, 'codex.args'), 'utf8'), '--no-daemon\nresume\nthread-a\n')
  assert.equal(readFileSync(join(dir, 'claude.args'), 'utf8'), '--resume\nthread-b\n')
})

test('opening a saved Task without a conversation leaves another workspace intact and launches only a shell', async t => {
  const { dir, shells } = fixture(t)
  const busy = await request('tab.create', { cwd: dir })
  const root = await request('task.create', { title: 'Older plan', projectId: dir })
  const { tabId } = await request('workspace.open', { taskId: root.id })
  assert.notEqual(tabId, busy.tabId)
  assert.equal((await request('pane.current', busy)).taskId, null)
  assert.equal(shells[1].options.env.MUNNI_TASK_ID, root.id)
  assert.deepEqual(shells[1].args, ['-l'])
  assert.ok(shells.every(s => !s.writes.length))
  const pane = (await request('pane.list', { tabId }))[0]
  shells[1].process = 'codex'
  await hook(pane, 'codex', 'new-main', 'startup')
  await request('tab.close', { tabId })
  shells[1].exit({ exitCode: 0 })
  await request('workspace.open', { taskId: root.id })
  assert.match(shells[2].args.at(-1), /^codex --no-daemon resume 'new-main'/)
})

test('an archived conversation is skipped after an explicit detach and never inferred from another saved ID', async t => {
  const { close, open, main, worker, root, child, shells } = await workspaceFixture(t)
  await close()
  await request('task.detach', { taskId: root.id, sessionId: main.sessionId })
  await request('task.detach', { taskId: child.id, sessionId: worker.sessionId })
  await taskCommand('remember', [root.id, 'codex', 'something-else'])
  shells[0].exit({ exitCode: 0 })
  shells[1].exit({ exitCode: 0 })
  await open()
  assert.equal(shells.length, 5)
  assert.ok(shells.slice(3).every(s => s.args.join(' ') === '-l'))
})

test('Codex memory consolidation cannot replace a live worker or make Tree reconnect launch a duplicate', async t => {
  const { dir, shells } = fixture(t)
  const root = await request('task.create', { title: 'Ship', projectId: dir })
  const task = await request('task.create', { title: 'Client', parentTaskId: root.id })
  const pane = await request('tab.create', { taskId: task.id })
  shells[0].process = 'codex'
  await hook(pane, 'codex', 'working', 'startup', { cwd: dir })
  const lookup = conversationId => request('agent.lookup', { provider: 'codex', conversationId })
  const original = process.env.CODEX_HOME
  t.after(() => {
    if (original === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = original
  })
  delete process.env.CODEX_HOME
  await hook(pane, 'codex', 'background', 'startup', { cwd: join(homedir(), '.codex', 'memories'), transcript_path: null })
  assert.equal(await lookup('background'), null)
  process.env.CODEX_HOME = join(dir, 'custom-home')
  const cwd = join(process.env.CODEX_HOME, 'memories')
  await hook(pane, 'codex', 'background', undefined, { cwd, transcript_path: undefined })
  await hook(pane, 'codex', 'background', 'compact', { cwd, transcript_path: null })
  assert.equal(await lookup('background'), null)
  assert.equal((await lookup('working')).taskId, task.id)
  const snapshot = await request('layout.snapshot', { watch: true })
  assert.equal(snapshot.sessions[0].taskId, task.id)
  assert.equal(snapshot.sessions[0].agent, 'codex')
  assert.equal(snapshot.sessions[0].agentCwd, dir)
  assert.deepEqual(snapshot.resumableTasks, [task.id])
  const existing = await request('layout.reconnectTask', { tabId: pane.tabId, taskId: task.id })
  assert.equal(existing.sessionId, pane.sessionId)
  assert.equal(shells.length, 1)
  await hook(pane, 'codex', 'interactive', 'startup', { cwd })
  assert.equal((await lookup('interactive')).sessionId, pane.sessionId)
  assert.equal(await lookup('working'), null)
  await hook(pane, 'codex', 'working', 'resume', { cwd, transcript_path: null })
  assert.equal((await lookup('working')).taskId, task.id)
  await hook(pane, 'codex', 'fresh', 'clear', { cwd, transcript_path: null })
  assert.equal((await lookup('fresh')).taskId, null)
})

test('Tree reconnect resumes one saved conversation in its own tab and reuses pending and live agents', async t => {
  const { dir, shells } = fixture(t)
  const root = await request('task.create', { title: 'Parent', projectId: dir })
  const cwd = join(dir, 'worker')
  mkdirSync(cwd)
  const task = await request('task.create', { title: '02 · Client', parentTaskId: root.id, projectId: dir, workingDirectory: cwd })
  const main = await request('tab.create', { taskId: root.id })
  const other = await request('tab.create', { cwd: dir })
  const reconnect = (tabId = main.tabId) => request('layout.reconnectTask', { taskId: task.id, tabId })
  await assert.rejects(reconnect(), /저장된 대화/)
  await taskCommand('remember', [task.id, 'codex', 'saved-client'])
  await assert.rejects(reconnect(other.tabId), /워크스페이스/)
  const [a, b] = await Promise.all([reconnect(), reconnect()])
  assert.equal(a.sessionId, b.sessionId)
  assert.equal(shells.length, 3)
  assert.equal(a.name, task.title)
  assert.equal(shells[2].options.cwd, cwd)
  assert.match(shells[2].args.at(-1), /^codex --no-daemon resume 'saved-client'/)
  assert.equal(a.taskId, null)
  shells[2].process = 'codex'
  await hook(a, 'codex', 'saved-client', 'resume')
  const existing = await reconnect()
  assert.equal(existing.sessionId, a.sessionId)
  assert.equal(existing.taskId, task.id)
  assert.equal(shells.length, 3)
  assert.ok(shells.every(shell => !shell.writes.length))
  const snapshot = await request('layout.snapshot', { watch: true })
  assert.deepEqual(snapshot.resumableTasks, [task.id])
  assert.deepEqual(snapshot.tabs[0].pages.map(page => page.page.name), ['1', task.title])
  assert.equal(snapshot.tabs[0].pages[1].sessionId, a.sessionId)
  await request('pane.close', { paneId: a.paneId })
  await request('layout.openSession', { sessionId: a.sessionId, tabId: main.tabId })
  const page = (await request('layout.snapshot', {})).tabs[0].pages[1].page
  assert.equal(page.name, task.title)
  await request('page.rename', { tabId: main.tabId, pageId: page.id, name: 'UI review' })
  await reconnect()
  assert.equal((await request('layout.snapshot', {})).tabs[0].pages[1].page.name, 'UI review')
  assert.equal(shells.length, 3)
})

test('reconnected agents and old full-title tabs use plan captions across server restarts', async t => {
  const { dir, shells, restart } = fixture(t)
  const root = await request('task.create', { title: 'Parent', projectId: dir })
  const title = '02 · 노트 분석 요청 직후부터 편집기에서 진행 상태를 표시한다'
  const task = await request('task.create', { title, parentTaskId: root.id, projectId: dir })
  await request('plan.update', { taskId: root.id, plan: {
    goal: 'Analysis', approach: 'API then UI', tests: [], prs: [],
    phases: [{ id: 'api', title: 'API' }, { id: 'ui', title, taskId: task.id, tabTitle: '노트 분석 추적' }],
    workers: [{ taskId: task.id, role: 'UI' }],
  } })
  const { tabId } = await request('tab.create', { taskId: root.id })
  await taskCommand('remember', [task.id, 'codex', 'ui-tab'])
  const agent = await request('layout.reconnectTask', { tabId, taskId: task.id })
  shells[1].process = 'codex'
  await hook(agent, 'codex', 'ui-tab', 'resume')
  const page = async () => (await request('layout.snapshot', {})).tabs[0].pages[1].page
  assert.equal((await page()).name, '02 · 노트 분석 추적')
  assert.equal(agent.name, title)
  // Simulate a tab saved before short captions were supported.
  await request('page.rename', { tabId, pageId: (await page()).id, name: title })
  restart()
  assert.equal((await page()).name, '02 · 노트 분석 추적')
  await request('page.rename', { tabId, pageId: (await page()).id, name: '내 작업' })
  restart()
  assert.equal((await page()).name, '내 작업')
})

test('Tree reconnect never picks between multiple conversations or overwrites an existing shell', async t => {
  const { dir, shells } = fixture(t)
  const task = await request('task.create', { title: 'Parent', projectId: dir })
  const { tabId } = await request('tab.create', { taskId: task.id })
  const reconnect = () => request('layout.reconnectTask', { tabId, taskId: task.id })
  await taskCommand('remember', [task.id, 'claude', 'first'])
  await reconnect()
  assert.match(shells[1].args.at(-1), /^claude --resume 'first'/)
  assert.equal((await request('layout.snapshot', {})).tabs[0].pages[1].page.name, task.title)
  assert.deepEqual(shells[0].writes, [])
  shells[1].exit({ exitCode: 0 })
  await taskCommand('remember', [task.id, 'codex', 'second'])
  await assert.rejects(reconnect(), /저장된 대화/)
  assert.deepEqual((await request('layout.snapshot', { watch: true })).resumableTasks, [])
  assert.equal(shells.length, 2)
})

test('legacy Tasks restore a verified link but never pick a random conversation when several match', async t => {
  const { dir, shells } = fixture(t)
  const a = await request('task.create', { title: 'One', projectId: dir })
  const b = await request('task.create', { title: 'Many', projectId: dir })
  await taskCommand('remember', [a.id, 'codex', 'my-conversation'])
  await taskCommand('remember', [b.id, 'claude', 'first'])
  await taskCommand('remember', [b.id, 'codex', 'second'])
  await request('workspace.open', { taskId: a.id })
  assert.match(shells[0].args.at(-1), /^codex --no-daemon resume 'my-conversation'/)
  assert.equal((await request('layout.snapshot', {})).tabs[0].pages[0].page.name, a.title)
  const many = await request('workspace.open', { taskId: b.id })
  assert.match(many.warnings[0], /multiple conversations/)
  assert.deepEqual(shells[1].args, ['-l'])
})

test('corrupt archives and option-like conversation IDs cannot launch commands', async t => {
  const { root, dir, shells, close, open, restart } = await workspaceFixture(t)
  await assert.rejects(taskCommand('remember', [root.id, 'codex', '--last']), /Unknown option|Invalid agent/)
  await assert.rejects(request('agent.remember', { provider: 'claude', taskId: root.id, conversationId: '--continue' }), /Invalid agent/)
  await close()
  restart()
  const file = join(dir, 'closed-workspaces', root.id + '.json')
  const data = JSON.parse(readFileSync(file, 'utf8'))
  data.tab.pages[0].second.agent.conversationId = "x'; touch X"
  writeFileSync(file, JSON.stringify(data))
  assert.match((await open()).warnings[0], /Could not read/)
  assert.equal(shells.length, 4)
  assert.deepEqual(shells[3].args, ['-l'])
})

test('Munni skills follow only a live Codex session, including restart and compaction', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const event = { hook_event_name: 'SessionStart', source: 'startup', session_id: 'local', cwd: dir }
  const start = extra => sessionStart('codex', Readable.from([JSON.stringify({ ...event, ...extra })]))
  // The same working directory alone never activates a skill.
  assert.equal(await start(), undefined)
  process.env.MUNNI_SESSION_ID = pane.sessionId
  assert.equal(await start(), undefined)
  process.env.MUNNI_PANE_ID = pane.paneId
  await assert.rejects(start(), /matching agent/)
  shells[0].process = 'codex'
  assert.equal(await start({ agent_id: 'subagent' }), undefined)
  for (const source of ['startup', 'resume', 'compact', 'clear', 'fork']) {
    const reply = await start({ source, session_id: source === 'fork' ? 'new-fork' : 'local' })
    if (source === 'resume') {
      assert.equal(reply, undefined)
      continue
    }
    const { hookEventName, additionalContext } = reply.hookSpecificOutput
    assert.equal(hookEventName, 'SessionStart')
    for (const name of ['munni-terminal', 'munni-work-tracking', 'munni-commit-tracking']) {
      const file = join(__dirname, '../skills', name, 'SKILL.md')
      assert.ok(additionalContext.includes(JSON.stringify(file)))
    }
    assert.match(additionalContext, /munni request start --revision/)
  }
  assert.equal(await start({ source: 'compact', session_id: 'stale' }), undefined)
  assert.equal(await start({ hook_event_name: 'UserPromptSubmit', prompt: 'Fix' }), undefined)
  await assert.rejects(hook({ ...pane, paneId: 'wrong' }, 'codex', 'local', 'startup'), /matching agent/)
})

for (const provider of ['codex', 'claude']) {
  test(provider + ' /resume reconnects an existing draft, context and checks in a new workspace after restart', async t => {
    const { dir, last, shells, restart } = fixture(t)
    const first = await request('tab.create', { cwd: dir })
    shells[0].process = provider
    const conversationId = 'thread-123'
    const start = await hook(first, provider, conversationId, 'startup')
    if (provider === 'claude') assert.equal(start, undefined)
    else assert.ok(start.hookSpecificOutput.additionalContext.includes('munni-terminal'))
    await taskCommand('create', ['--current', '--title', 'Original', '--project', dir, '--json'])
    const taskId = last().id
    await request('plan.update', { taskId, plan: { goal: 'Feature', approach: 'Implement', prs: [], tests: [
      { id: 'integration', level: 'integration', name: 'Flow', type: 'Integration', purpose: 'Check', given: 'A', when: 'B', then: 'C' },
    ] } })
    const index = join(dir, 'conversation-links.json')
    const saved = readFileSync(index, 'utf8')
    assert.deepEqual(JSON.parse(saved).links, [{ provider, conversationId, taskId, workspaceId: first.tabId }])
    assert.ok(!saved.includes(first.sessionId))
    assert.doesNotMatch(saved, /sensitive|Implement/)
    await request('tab.close', { tabId: first.tabId })
    restart()
    const other = await request('tab.create', { cwd: dir })
    const target = await request('tab.create', { cwd: dir })
    shells.at(-1).process = provider
    // A change made while this agent was away must appear on reattachment.
    await request('work.add', { taskId, kind: 'decision', summary: 'Backend changed its contract' })
    const before = await request('work.show', { taskId })
    const reply = await hook(target, provider, conversationId, 'resume')
    assert.ok(reply.hookSpecificOutput.additionalContext.includes(taskId))
    assert.equal(reply.hookSpecificOutput.additionalContext.includes('munni-work-tracking'), false)
    const { tabs, sessions } = await request('layout.snapshot', {})
    assert.deepEqual(tabs.map(tab => tab.id), [other.tabId, target.tabId])
    assert.deepEqual(tabs.map(tab => tab.taskId), [null, taskId])
    assert.equal(sessions[1].id, target.sessionId)
    assert.equal(sessions[1].taskId, taskId)
    assert.equal(before.checks.length, 1)
    assert.equal(before.nodes[0].planStatus, 'draft')
    const repeat = await hook(target, provider, conversationId, 'resume')
    if (provider === 'codex') assert.equal(repeat, undefined)
    assert.deepEqual(await request('work.show', { taskId }), before)
    assert.equal((await request('task.list', {})).length, 1)
    assert.equal(readFileSync(index, 'utf8'), saved)
    assert.deepEqual(shells.at(-1).writes, [])
  })
}

test('only a matching resume restores a saved conversation and changing conversations drops the old context', async t => {
  const { dir, shells } = fixture(t)
  const a = await request('task.create', { title: 'A', projectId: dir })
  const b = await request('task.create', { title: 'B', projectId: dir })
  const target = await request('tab.create', { cwd: dir })
  const active = async () => (await request('pane.current', { sessionId: target.sessionId })).taskId
  await taskCommand('remember', [a.id, 'codex', 'same-id'])
  await taskCommand('remember', [b.id, 'codex', 'second'])
  shells[0].process = 'claude'
  await hook(target, 'claude', 'same-id', 'resume')
  assert.equal(await active(), null)
  shells[0].process = 'codex'
  for (const source of ['startup', 'fork', 'compact', 'clear']) {
    await hook(target, 'codex', 'same-id', source)
    assert.equal(await active(), null)
  }
  await hook(target, 'codex', 'same-id', 'resume')
  assert.equal(await active(), a.id)
  await hook(target, 'codex', 'same-id', 'compact')
  assert.equal(await active(), a.id)
  await hook(target, 'codex', 'second', 'resume')
  assert.equal(await active(), b.id)
  await hook(target, 'codex', 'ordinary', 'resume')
  assert.equal(await active(), null)
  await hook(target, 'codex', 'same-id', 'resume')
  assert.equal(await active(), a.id)
  await hook(target, 'codex', 'new-thread', 'clear')
  assert.equal(await active(), null)
  await request('task.delete', { taskId: a.id })
  await hook(target, 'codex', 'same-id', 'resume')
  assert.equal(await active(), null)
  assert.ok(!readFileSync(join(dir, 'conversation-links.json'), 'utf8').includes(a.id))
})

test('protect unrelated assignments on resume, retain identity across terminal close, forget on explicit detach', async t => {
  const { dir, shells } = fixture(t)
  const a = await request('task.create', { title: 'A', projectId: dir })
  const b = await request('task.create', { title: 'B', projectId: dir })
  const first = await request('tab.create', { cwd: dir })
  shells[0].process = 'codex'
  await hook(first, 'codex', 'work', 'startup')
  await request('task.attach', { taskId: a.id, sessionId: first.sessionId })
  shells[0].exit({ exitCode: 0 })
  const second = await request('tab.create', { taskId: b.id })
  shells[1].process = 'codex'
  const reply = await hook(second, 'codex', 'work', 'resume')
  assert.match(reply.systemMessage, /another|already linked/)
  assert.equal(reply.hookSpecificOutput, undefined)
  assert.equal((await request('pane.current', { sessionId: second.sessionId })).taskId, b.id)
  const agent = { provider: 'codex', conversationId: 'work' }
  await assert.rejects(request('pane.current', { sessionId: second.sessionId, agent }), /already linked/)
  await assert.rejects(request('plan.update', {
    taskId: b.id, link: { ...second, agent }, plan: { goal: 'Wrong', approach: 'Wrong', prs: [], tests: [] },
  }), /already linked/)
  assert.equal(await request('plan.show', { taskId: b.id }), null)
  await request('task.detach', { taskId: b.id, sessionId: second.sessionId })
  await hook(second, 'codex', 'work', 'resume')
  assert.equal((await request('pane.current', { sessionId: second.sessionId })).taskId, a.id)
  await request('task.detach', { taskId: a.id, sessionId: second.sessionId })
  await hook(second, 'codex', 'work', 'resume')
  assert.equal((await request('pane.current', { sessionId: second.sessionId })).taskId, null)
})

test('returning to a shell expires the caller but the next conversation can replace its old context', async t => {
  const { dir, shells } = fixture(t)
  const a = await request('task.create', { title: 'A', projectId: dir })
  const b = await request('task.create', { title: 'B', projectId: dir })
  const pane = await request('tab.create', { cwd: dir })
  const first = { provider: 'codex', conversationId: 'first' }
  await taskCommand('remember', [a.id, 'codex', 'first'])
  await taskCommand('remember', [b.id, 'claude', 'second'])
  await assert.rejects(taskCommand('remember', [b.id, 'codex', 'first']), /already linked/)
  shells[0].process = 'codex'
  await hook(pane, 'codex', 'first', 'resume')
  shells[0].process = 'zsh'
  assert.equal(await request('agent.lookup', first), null)
  shells[0].process = 'claude'
  await hook(pane, 'claude', 'second', 'resume')
  assert.equal((await request('pane.current', pane)).taskId, b.id)
  shells[0].process = 'zsh'
  await request('agent.lookup', first)
  shells[0].process = 'codex'
  await hook(pane, 'codex', 'ordinary', 'startup')
  assert.equal((await request('pane.current', pane)).taskId, null)
  await hook(pane, 'codex', 'first', 'resume')
  assert.equal((await request('pane.current', pane)).taskId, a.id)
  shells[0].process = 'zsh'
  await request('task.detach', { sessionId: pane.sessionId, taskId: a.id })
  shells[0].process = 'codex'
  await hook(pane, 'codex', 'first', 'resume')
  assert.equal((await request('pane.current', pane)).taskId, null)
})

test('a worker resumes its assigned child Task and ignores invalid or unrelated hook events', async t => {
  const { dir, shells } = fixture(t)
  const root = await request('task.create', { title: 'Root', projectId: dir })
  const task = await request('task.create', { title: 'Worker', projectId: dir, parentTaskId: root.id })
  const first = await request('tab.create', { taskId: task.id })
  shells[0].process = 'claude'
  await hook(first, 'claude', 'worker', 'startup')
  shells[0].exit({ exitCode: 0 })
  const second = await request('tab.create', { cwd: dir })
  shells[1].process = 'claude'
  await assert.rejects(hook({ ...second, paneId: 'wrong' }, 'claude', 'worker', 'resume'), /matching agent/)
  await assert.rejects(hook(second, 'claude', '../worker', 'resume'), /Invalid agent/)
  for (const overrides of [{ agent_id: 'other' }, { source: 'invalid' }, { hook_event_name: 'Stop' }]) {
    const event = { hook_event_name: 'SessionStart', source: 'resume', session_id: 'worker', ...overrides }
    assert.equal(await sessionStart('claude', Readable.from([JSON.stringify(event)])), undefined)
    assert.equal((await request('pane.current', second)).taskId, null)
  }
  await hook(second, 'claude', 'worker', 'resume')
  assert.equal((await request('pane.current', second)).taskId, task.id)
  assert.equal((await request('work.show', { taskId: task.id })).rootId, root.id)
})

test('a damaged conversation index is reported and never overwritten by new links', async t => {
  const { dir, restart, shells } = fixture(t)
  const file = join(dir, 'conversation-links.json')
  const task = await request('task.create', { title: 'Existing', projectId: dir })
  writeFileSync(file, '{broken')
  restart()
  const pane = await request('tab.create', { cwd: dir })
  shells.at(-1).process = 'codex'
  await assert.rejects(hook(pane, 'codex', 'first', 'resume'), /Cannot load conversation links/)
  await assert.rejects(taskCommand('remember', [task.id, 'codex', 'first']), /Cannot load conversation links/)
  assert.equal((await request('pane.current', pane)).taskId, null)
  assert.equal(readFileSync(file, 'utf8'), '{broken')
  assert.equal((await request('task.get', { taskId: task.id })).title, 'Existing')
})

test('an agent identified by the CLI can resume through confirmed pairing when hook environment is missing', async t => {
  const { dir, shells, last } = fixture(t)
  const first = await request('tab.create', { cwd: dir })
  process.env.CODEX_THREAD_ID = 'agent-123'
  process.env.MUNNI_SESSION_ID = first.sessionId
  process.env.MUNNI_PANE_ID = first.paneId
  shells[0].process = 'codex'
  await taskCommand('create', ['--current', '--title', 'A', '--project', dir, '--json'])
  const taskId = last().id
  shells[0].exit({ exitCode: 0 })
  delete process.env.MUNNI_SESSION_ID
  delete process.env.MUNNI_PANE_ID
  const second = await request('tab.create', { cwd: dir })
  shells[1].process = 'codex'
  await layoutCommand('pane', 'pair', ['--json'])
  await request('agent.accept', { link: second, code: last().code })
  await layoutCommand('pane', 'current', ['--json'])
  assert.equal(last().taskId, taskId)
})

test('compatible legacy servers link the new Task and verify it without duplicating saved tasks', async t => {
  const { dir } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const input = { projectId: dir, title: 'Existing widget' }
  let attachments = 0
  const legacy = (method, { link, ...params }) => {
    if (method === 'task.attach') attachments++
    return request(method, params)
  }
  const saved = await createLinkedTask(legacy, pane, input)
  assert.equal(attachments, 1)
  assert.equal((await request('pane.current', { sessionId: pane.sessionId })).taskId, saved.id)
  await linkTask(legacy, pane, saved.id)
  assert.equal(attachments, 1)
  await assert.rejects(createLinkedTask(legacy, pane, input), /already linked/)
  assert.equal((await request('task.list', {})).length, 1)
  const next = await request('tab.create', { cwd: dir })
  const denied = (method, params) => {
    if (method === 'task.attach') throw new Error('Connection lost')
    return legacy(method, params)
  }
  await assert.rejects(createLinkedTask(denied, next, input), /was saved. Link unverified/)
  const all = await request('task.list', {})
  assert.equal(all.length, 2)
  await linkTask(legacy, next, all[1].id)
  assert.equal((await request('task.list', {})).length, 2)
})

test('linking an existing draft verifies the tab and refuses stale selections or reassignment', async t => {
  const { dir, last } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  process.env.MUNNI_SESSION_ID = pane.sessionId
  const first = await request('task.create', { projectId: dir, title: 'First' })
  const second = await request('task.create', { projectId: dir, title: 'Second' })
  const file = join(dir, 'draft.json')
  const plan = { goal: 'Test', approach: 'Check', prs: [], tests: [] }
  writeFileSync(file, JSON.stringify(plan))
  await assert.rejects(planCommand('update', [first.id, '--current', '--file', file]), /Link the intended/)
  assert.equal(await request('plan.show', { taskId: first.id }), null)
  await request('plan.update', { taskId: first.id, plan })
  await taskCommand('attach', [first.id, '--current'])
  await layoutCommand('pane', 'current', ['--json'])
  assert.equal(last().taskId, first.id)
  await assert.rejects(taskCommand('attach', [second.id, '--current']), /already linked/)
  await assert.rejects(request('task.attach', { taskId: second.id, sessionId: pane.sessionId, link: pane }), /already linked/)
  await assert.rejects(request('task.create', { projectId: dir, title: 'Stale', link: { ...pane, tabId: 'stale' } }), /closed or moved/)
  assert.equal((await request('task.list', {})).length, 2)
  assert.equal((await request('plan.show', { taskId: first.id })).revision, 1)
})

test('CLI and RPC reject missing or stale revisions and retain test plans', async t => {
  const { dir, last } = fixture(t)
  await taskCommand('create', ['--title', 'API', '--project', dir, '--json'])
  const { id } = last()
  await assert.rejects(taskCommand('update', [id, '--status', 'completed']), /--revision/)
  await taskCommand('update', [id, '--status', 'in_progress', '--revision', '1', '--json'])
  assert.equal(last().revision, 2)
  await assert.rejects(request('task.update', { taskId: id, patch: { status: 'completed' } }), /revision/)
  await assert.rejects(taskCommand('update', [id, '--status', 'completed', '--revision', '1']), /revision/)
  const path = join(dir, 'draft.json')
  writeFileSync(path, JSON.stringify({
    goal: 'Test', approach: 'Unit tests',
    prs: [{ id: 'p', title: 'Add', purpose: 'Extend', scope: 'API', commits: [
      { id: 'c', message: 'Add test', purpose: 'Check contract', changes: [], plannedFiles: [] },
    ] }],
    tests: [{ id: 't', name: '선택', type: 'unit', purpose: 'Check', given: 'input', when: 'run', then: 'pass', commitId: 'c' }],
  }))
  await planCommand('update', [id, '--file', path, '--json'])
  assert.equal(last().revision, 1)
  await planCommand('tests', [id, '--json'])
  assert.equal(last()[0].name, '선택')
  await assert.rejects(planCommand('confirm', [id]), /--revision/)
  await assert.rejects(request('plan.confirm', { taskId: id }), /revision/)
  await planCommand('confirm', [id, '--revision', '1', '--json'])
  const args = [id, 'c', '--status', 'in_progress', '--json']
  await assert.rejects(planCommand('commit-status', args), /--revision/)
  await assert.rejects(request('plan.commitStatus', { taskId: id, commitId: 'c', status: 'completed' }), /revision/)
  await planCommand('commit-status', [...args, '--revision', '2'])
  assert.equal(last().prs[0].commits[0].status, 'in_progress')
})

test('external CLI can control only a shell it created, until an agent or Task takes over', async t => {
  const { dir, shells, last } = fixture(t)
  const create = async () => {
    await sessionCommand('create', ['--cwd', dir, '--json'])
    const shell = last()
    assert.equal(shell.shellKey, undefined)
    return shell.id
  }
  const sessionId = await create()
  await assert.rejects(cliRequest('session.write', { sessionId, data: 'raw' }), /calling terminal/)
  await assert.rejects(cliRequest('session.read', { sessionId, shellKey: 'invalid' }), /calling terminal/)
  await sessionCommand('rename', [sessionId, 'example'])
  await sessionCommand('send', [sessionId, '--enter', 'hello'])
  assert.deepEqual(shells[0].writes, ['hello\r'])
  await sessionCommand('read', [sessionId])
  await sessionCommand('kill', [sessionId])
  const gui = await request('tab.create', { cwd: dir })
  await assert.rejects(sessionCommand('kill', [gui.sessionId]), /calling terminal/)
  const withTask = await create()
  const { id: taskId } = await request('task.create', { title: 'protected', projectId: dir })
  await request('task.attach', { taskId, sessionId: withTask })
  await assert.rejects(sessionCommand('send', [withTask, 'no']), /calling terminal/)
  await request('task.detach', { taskId, sessionId: withTask })
  await assert.rejects(sessionCommand('read', [withTask]), /calling terminal/)
  const active = await create()
  shells.at(-1).process = 'codex'
  await assert.rejects(sessionCommand('key', [active, 'enter']), /calling terminal/)
  shells.at(-1).process = 'zsh'
  await assert.rejects(sessionCommand('kill', [active]), /calling terminal/)
})

test('concurrent send --enter commands submit one complete message each', async t => {
  const { shells, dir } = fixture(t)
  const { sessionId } = await request('tab.create', { cwd: dir })
  process.env.MUNNI_SESSION_ID = sessionId
  await Promise.all([
    sessionCommand('send', [sessionId, '--enter', 'one']),
    sessionCommand('send', [sessionId, '--paste', '--enter', 'two\nlines']),
  ])
  assert.deepEqual(shells[0].writes.sort(), ['one\r', '\x1b[200~two\nlines\x1b[201~\r'].sort())
  await sessionCommand('send', [sessionId, 'raw'])
  assert.equal(shells[0].writes.at(-1), 'raw')
})

test('a failed split leaves the existing workspace and terminal unchanged', async t => {
  const { dir, shells } = fixture(t)
  const { paneId } = await request('tab.create', { cwd: dir })
  const before = await request('layout.snapshot', {})
  const split = { target: { paneId }, direction: 'right' }
  await assert.rejects(request('pane.split', { ...split, taskId: 'missing' }), /Task does not exist/)
  await assert.rejects(request('pane.split', { ...split, cwd: join(dir, 'missing') }), /working directory/)
  assert.deepEqual(await request('layout.snapshot', {}), before)
  assert.equal(shells.length, 1)
})

test('the terminal reports the same grid as the renderer for mixed Korean and styled CLI text', t => {
  const screen = new Screen(true)
  t.after(() => screen.dispose())
  assert.deepEqual([cellWidth, cellHeight], [8, 20])
  assert.equal(screen.write('\x1b[16t'), `\x1b[6;${cellHeight};${cellWidth}t`)
  screen.write('Codex 한글\x1b[1mBold\x1b[0;2m dim')
  const { lines, x } = screen.frame()
  assert.deepEqual(lines[0].slice(0, 5).map(r => r.width), [6, 2, 2, 4, 4])
  assert.equal(x * cellWidth, 144)
})

test('terminal pixel reports and mouse tracking use the full line height after resizing', t => {
  const screen = new Screen()
  t.after(() => screen.dispose())
  screen.resize(100, 30, cellWidth, cellHeight)
  assert.equal(screen.write('\x1b[14t'), '\x1b[4;600;800t')
  screen.write('\x1b[?1000h\x1b[?1006h')
  assert.equal(screen.wheel(1, cellWidth, cellHeight - 1, 0), '\x1b[<65;2;1M')
  assert.equal(screen.wheel(1, cellWidth, cellHeight, 0), '\x1b[<65;2;2M')
})

test('pointer reports honor the live mouse mode, active viewport, button and cell geometry', t => {
  const screen = new Screen()
  t.after(() => screen.dispose())
  screen.resize(40, 4, cellWidth, cellHeight)
  const press = () => screen.pointer('press', 0, cellWidth, cellHeight - 1, 0)
  assert.equal(screen.frame().mouseTracking, undefined)
  assert.equal(press(), '')
  screen.write('\x1b[?1000h\x1b[?1006h')
  assert.equal(screen.frame().mouseTracking, 'click')
  assert.equal(press(), '\x1b[<0;2;1M')
  assert.equal(screen.pointer('move', 0, 0, cellHeight, 0), '')
  assert.equal(screen.pointer('release', 0, -8, 999, 0), '\x1b[<0;1;4m')
  assert.equal(screen.pointer('press', 0, 0, 0, 1), '')
  assert.equal(screen.pointer('press', 1, 0, 0, 0), '\x1b[<1;1;1M')
  assert.equal(screen.pointer('release', 1, 0, 0, 0), '\x1b[<1;1;1m')
  screen.write('\x1b[?1002h')
  assert.equal(screen.frame().mouseTracking, 'drag')
  assert.equal(screen.pointer('move', -1, 0, cellHeight, 0), '')
  assert.equal(screen.pointer('press', 2, 0, 0, 2), '\x1b[<18;1;1M')
  assert.equal(screen.pointer('move', 2, 0, cellHeight, 0), '\x1b[<34;1;2M')
  assert.equal(screen.pointer('move', 2, 1, cellHeight, 0), '')
  assert.equal(screen.pointer('release', 2, 0, cellHeight, 0), '\x1b[<2;1;2m')
  screen.write('\x1b[?1003h')
  assert.equal(screen.frame().mouseTracking, 'motion')
  assert.equal(screen.pointer('move', -1, cellWidth, cellHeight, 0), '\x1b[<35;2;2M')
  screen.write('\r\nline'.repeat(10))
  screen.wheel(-2, 0, 0, 1)
  assert.equal(screen.frame().mouseTracking, undefined)
  assert.equal(press(), '')
  screen.wheel(2, 0, 0, 1)
  assert.equal(press(), '\x1b[<0;2;1M')
  screen.write('\x1b[?1003l\x1b[?1002l\x1b[?1000l')
  assert.equal(press(), '')
})

test('mouse input cannot be forged as a key or sent after a TUI disables tracking', async t => {
  const { dir, shells } = fixture(t)
  const { sessionId } = await request('tab.create', { cwd: dir })
  const screens = new Screens({ request }, () => {})
  t.after(() => screens.clear())
  shells[0].output('\x1b[?1003h\x1b[?1006h')
  await screens.attach(sessionId)
  const input = overrides => screens.input(sessionId, {
    kind: 'mouse', action: 'press', button: 0, x: 4, y: 1, mods: 0, ...overrides,
  })
  assert.equal(screens.frame(sessionId).mouseTracking, 'motion')
  for (const bad of [{ button: -1 }, { action: 'Paste' }, { button: 3 }, { x: NaN }, { y: Infinity }]) {
    assert.throws(() => input(bad), /Invalid mouse input/)
  }
  await input()
  await input({ action: 'release' })
  screens.output({ sessionId, sequence: 2, data: '\x1b[?1003l' })
  await input()
  assert.deepEqual(shells[0].writes, ['\x1b[<0;1;1M', '\x1b[<0;1;1m'])
})

test('queries are answered once across partial output, view replay, resize and detach', async t => {
  const { shells, dir } = fixture(t)
  const { sessionId } = await request('tab.create', { cwd: dir })
  const shell = shells[0]
  shell.output('hello\x1b[')
  shell.output('6n')
  assert.deepEqual(shell.writes, ['\x1b[1;6R'])
  const screens = new Screens({ request }, () => {})
  await screens.attach(sessionId)
  await screens.resize(sessionId, 100, 30, 9, 20)
  const data = '\x1b[18t'
  shell.output(data)
  screens.output({ sessionId, sequence: 3, data })
  screens.detach(sessionId)
  await request('tab.close', { tabId: (await request('pane.current', { sessionId })).tabId })
  shell.output('\x1b[6n')
  await delay(10)
  assert.deepEqual(shell.writes, ['\x1b[1;6R', '\x1b[8;30;100t', '\x1b[1;6R'])
})

test('ending a terminal stops its PTY and frees its name without detaching it or closing its neighbor', async t => {
  const spawn = pty.spawn
  const { dir } = fixture(t)
  const main = await request('tab.create', { cwd: dir })
  let shell
  let exited = false
  pty.spawn.mock.mockImplementationOnce((_, args, options) => {
    shell = spawn('/bin/sh', ['-c', 'printf ready; read line'], { ...options, env: { PATH: '/usr/bin:/bin' } })
    shell.onExit(() => { exited = true })
    return shell
  })
  const { sessionId, name } = await request('tab.addPage', { tabId: main.tabId })
  t.after(() => { if (!exited) shell.kill('SIGKILL') })
  for (let i = 0; i < 100 && !(await request('session.read', { sessionId })).includes('ready'); i++) await delay(20)
  assert.match(await request('session.read', { sessionId }), /ready/)
  assert.equal(exited, false)
  await request('session.kill', { sessionId })
  const { sessions, tabs } = await request('layout.snapshot', {})
  assert.deepEqual(sessions.map(s => s.id), [main.sessionId])
  assert.deepEqual(tabs[0].pages.map(page => page.sessionId), [main.sessionId])
  await assert.rejects(request('layout.openSession', { sessionId }), /no longer exists/)
  assert.equal((await request('tab.addPage', { tabId: main.tabId })).name, name)
  for (let i = 0; i < 200 && !exited; i++) await delay(20)
  assert.equal(exited, true)
})

test('a real PTY receives a cursor report with no renderer attached', async t => {
  const spawn = pty.spawn
  let shell
  t.mock.method(pty, 'spawn', (_, args, options) => {
    const script = 'stty raw -echo; printf "\\033[6n"; dd bs=1 count=6 2>/dev/null | od -A n -t x1'
    shell = spawn('/bin/sh', ['-c', script], { ...options, env: { PATH: '/usr/bin:/bin' } })
    return shell
  })
  const manager = new SessionManager(() => {})
  const id = 'headless'
  manager.create({ sessionId: id, paneId: 'pane', tabId: 'tab', taskId: null }, () => {}, process.cwd())
  t.after(() => { if (manager.info(id).processStatus === 'running') shell.kill() })
  for (let i = 0; i < 150 && manager.info(id).processStatus === 'running'; i++) await delay(20)
  assert.equal(manager.info(id).exitCode, 0)
  assert.match(manager.read(id), /1b\s+5b\s+31\s+3b\s+31\s+52/)
})

const { contextCommand } = require('../dist/runtime/cli/context')
const { testCommand } = require('../dist/runtime/cli/test-results')
const { attention, nextAction, assignedPlan } = require('../dist/runtime/shared/work')

async function workspace(t) {
  const f = fixture(t)
  const { dir } = f
  const main = await request('task.create', { title: 'Save settings', projectId: dir })
  const taskId = main.id
  const apiDir = join(dir, 'api')
  mkdirSync(apiDir)
  const api = await request('task.create', { title: 'API', parentTaskId: taskId, workingDirectory: apiDir })
  const ui = await request('task.create', { title: 'UI', parentTaskId: taskId })
  const scenario = { type: 'Unit', name: 'Save', purpose: 'Test saving', given: 'Form', when: 'Submitted', then: 'Saved' }
  const input = {
    goal: 'Save settings', approach: 'Validate updates',
    workers: [
      { taskId: api.id, role: 'Backend', stage: 'API', commitIds: ['service'], branch: 'feature/api', worktree: apiDir },
      { taskId: ui.id, role: 'Frontend', dependsOn: [api.id], commitIds: ['form'] },
    ],
    prs: [{ id: 'feature', title: 'Settings', purpose: 'Save', scope: 'Settings only',
      commits: ['form', 'service'].map(id => ({ id, purpose: id, message: id, changes: [id], plannedFiles: [id + '.ts'] })) }],
    tests: [
      { ...scenario, id: 'api', commitId: 'service' }, { ...scenario, id: 'ui', level: 'unit', taskId: ui.id },
      { ...scenario, id: 'full', level: 'integration', type: 'Browser' },
    ],
  }
  const plan = await request('plan.update', { taskId, plan: input })
  const show = () => request('work.show', { taskId })
  const report = async (testId, revision = 1) => request('test.record', {
    planTaskId: taskId, testId, revision, since: (await show()).cursor, source: 'reported', status: 'passed', cwd: dir,
  })
  return { ...f, main, api, ui, plan, taskId, show, report }
}

test('a child reads the full goal, assigned commits, prerequisites and optional integration checks', async t => {
  const { api, ui, plan, taskId, show } = await workspace(t)
  const work = await request('work.show', { taskId: ui.id })
  assert.equal(work.rootId, taskId)
  assert.deepEqual(work.nodes.find(n => n.id === ui.id).waitingFor, [api.id])
  assert.deepEqual(work.checks.map(c => c.taskId), [api.id, ui.id, taskId])
  assert.deepEqual(assignedPlan(plan, api.id).prs[0].commits.map(c => c.id), ['service'])
  assert.deepEqual(assignedPlan(plan, ui.id).tests.map(c => c.id), ['ui'])
  assert.equal(nextAction(work), 'Ready · API')
  await request('task.update', { taskId: api.id, revision: api.revision, patch: { status: 'completed' } })
  assert.deepEqual((await show()).nodes.find(n => n.id === ui.id).waitingFor, [])
  assert.ok(attention(await show()).some(item => item.includes('Unverified')))
  plan.tests.pop()
  await request('plan.update', { taskId, plan })
  assert.equal((await show()).checks.some(c => c.level === 'integration'), false)
})

test('rejects worker cycles, missing dependencies, ambiguous commits, unrelated Tasks and dangling links', async t => {
  const { plan, taskId, api, ui } = await workspace(t)
  async function invalid(edit, pattern) {
    const copy = structuredClone(plan)
    edit(copy.workers)
    await assert.rejects(request('plan.update', { taskId, plan: copy }), pattern)
  }
  await invalid(w => w[0].dependsOn.push(ui.id), /cycle/)
  await invalid(w => w[0].dependsOn.push('missing'), /Unknown dependency/)
  await invalid(w => w[0].commitIds.push('form'), /already assigned/)
  await invalid(w => { w[0].taskId = taskId; w[1].dependsOn = [] }, /child Task/)
  await assert.rejects(request('task.delete', { taskId: api.id }), /Remove this worker/)
  await assert.rejects(request('task.update', { taskId: ui.id, patch: { parentTaskId: null } }), /Remove this worker/)
  assert.equal((await request('plan.show', { taskId })).revision, 1)
})

test('agent handoff preserves evidence, ordered deltas and independently resolved attention', async t => {
  const { taskId, api, ui, last, show } = await workspace(t)
  const { cursor } = await show()
  await contextCommand('add', [taskId, '--kind', 'decision', '--summary', 'Agreed', '--original', 'Keep the UI', '--json'])
  const entry = last()
  await contextCommand('evidence', [taskId, String(entry.seq), '--json'])
  assert.equal(last().original, 'Keep the UI')
  await assert.rejects(request('work.evidence', { taskId: ui.id, seq: entry.seq }), /Evidence not found/)
  const items = await Promise.all(['question', 'approval'].map(kind =>
    request('work.add', { taskId: api.id, kind, summary: kind + ' needed', next: 'Check API' })))
  await contextCommand('show', [ui.id, '--since', String(cursor), '--json'])
  assert.deepEqual(last().events.map(e => e.seq), [entry.seq, ...items.map(i => i.seq)])
  assert.equal(last().open.length, 2)
  assert.equal(last().nodes.find(n => n.id === api.id).next, 'Check API')
  await contextCommand('resolve', [api.id, String(items[0].seq), '--summary', 'Answered'])
  await assert.rejects(contextCommand('resolve', [api.id, String(items[0].seq), '--summary', 'Again']), /open question/)
  assert.deepEqual(attention(await show()), ['approval needed'])
  await contextCommand('resolve', [api.id, String(items[1].seq), '--summary', 'Declined'])
  assert.deepEqual(attention(await show()), [])
  await contextCommand('show', [taskId, '--since', String(cursor), '--before', String(items[1].seq)])
  assert.equal(last().events.length, 2)
})

test('real local test runner stores worktree, stdout, exit code and screenshot without running invalid revisions', async t => {
  const { taskId, api, last, show, dir } = await workspace(t)
  const shot = join(dir, 'capture.png')
  writeFileSync(shot, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
  const run = (code, rev = '1') => testCommand('run', [taskId, 'api', '--revision', rev, '--screenshot', shot,
    '--json', '--', process.execPath, '-e', code])
  await assert.rejects(run('process.exit(2)', '99'), /current plan revision/)
  await run('console.log(process.cwd())')
  const event = last()
  assert.equal(event.run.source, 'command')
  assert.equal(event.run.status, 'passed')
  const evidence = await request('work.evidence', { taskId: api.id, seq: event.seq })
  assert.equal(evidence.log.trim(), api.effectiveWorkingDirectory)
  assert.match(evidence.screenshot, /^data:image\/png;base64,/)
  const exitCode = process.exitCode
  try {
    await run('console.error("expected failure"); process.exit(7)')
    assert.equal(process.exitCode, 7)
    assert.equal(last().run.status, 'failed')
  } finally { process.exitCode = exitCode }
  assert.ok(attention(await show()).some(item => item.includes('Failed')))
  await testCommand('record', [taskId, 'full', '--revision', '1', '--summary', 'Checked in app', '--status', 'passed'])
  assert.equal(last().run.source, 'reported')
  await testCommand('list', [api.id, '--json'])
  assert.equal(last().length, 1)
  assert.equal(last()[0].last.run.exitCode, 7)
})

test('a worker change invalidates only its unit and integration results, and races cannot overwrite results', async t => {
  const { taskId, api, show, report, dir } = await workspace(t)
  for (const id of ['api', 'ui', 'full']) await report(id)
  const { cursor } = await show()
  await request('work.add', { taskId: api.id, kind: 'change', summary: 'API changed' })
  assert.deepEqual((await show()).checks.map(c => c.status), ['stale', 'passed', 'stale'])
  const stale = { planTaskId: taskId, testId: 'api', revision: 1, since: cursor, source: 'reported', status: 'passed', cwd: dir }
  await assert.rejects(request('test.record', stale), /changed during/)
  const before = (await show()).cursor
  await report('api')
  await assert.rejects(request('test.record', { ...stale, since: before }), /changed during/)
  assert.deepEqual((await show()).checks.map(c => c.status), ['passed', 'passed', 'stale'])
})

test('test results survive cosmetic edits and become stale on expectation edits or removed and reused IDs', async t => {
  const { taskId, plan, report, show } = await workspace(t)
  await report('api')
  await report('ui')
  plan.prs[0].title = 'Updated title'
  const renamed = await request('plan.update', { taskId, plan })
  assert.equal((await show()).checks[0].status, 'passed')
  renamed.tests[0].then = 'Different outcome'
  const updated = await request('plan.update', { taskId, plan: renamed })
  assert.deepEqual((await show()).checks.map(c => c.status), ['stale', 'passed', 'not_run'])
  await assert.rejects(report('api', renamed.revision), /current plan revision/)
  await report('api', updated.revision)
  const removed = updated.tests.shift()
  const without = await request('plan.update', { taskId, plan: updated })
  without.tests.unshift(removed)
  await request('plan.update', { taskId, plan: without })
  assert.equal((await show()).checks[0].status, 'stale')
})

test('recorded Git status, tracked diff and handoff survive server-side store reload', async t => {
  const { execFileSync } = require('node:child_process')
  const { TaskStore } = require('../dist/runtime/server/task-store')
  const { PlanStore } = require('../dist/runtime/server/plan-store')
  const { WorkStore } = require('../dist/runtime/server/work-store')
  const { evidence } = require('../dist/runtime/cli/evidence')
  const { dir, api, taskId } = await workspace(t)
  const cwd = api.effectiveWorkingDirectory
  const git = (...args) => execFileSync('git', args, { cwd, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' } })
  git('init', '-q', '-b', 'feature/api')
  writeFileSync(join(cwd, 'api.ts'), 'initial\n')
  git('add', 'api.ts')
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'initial')
  writeFileSync(join(cwd, 'api.ts'), 'updated\n')
  const event = await request('work.add', { taskId: api.id, kind: 'change', summary: 'Updated API',
    evidence: evidence({ git: true }, cwd) })
  const tasks = new TaskStore(join(dir, 'tasks.json'))
  const plans = new PlanStore(join(dir, 'plans'), tasks, () => {})
  const restored = new WorkStore(join(dir, 'work'), tasks, plans, () => {})
  assert.equal(restored.show(taskId).events.at(-1).seq, event.seq)
  const snapshot = restored.evidence(api.id, event.seq).git
  assert.equal(snapshot.branch, 'feature/api')
  assert.match(snapshot.diff, /\+updated/)
  assert.match(snapshot.status, /api.ts/)
})

test('OSC 7501 is parsed on the live VT only, across writes, with no child or text payloads', () => {
  const server = new Screen(true)
  const view = new Screen()
  const reports = []
  const receive = (...args) => reports.push(args)
  try {
    const stream = '\x1b]7501;state=idle:app=codex\x1b\\' +
      '\x1b]7501;app=codex:kind=permission:state=blocked:msg=cHJpdmF0ZQ==\x07' +
      '\x1b]7501;state=done:id=worker/1\x07\x1b]7501;state=clear:id=worker\x07' +
      '\x1b]7501;state=bogus\x07\x1b]7501;state=working:msg=Cg==\x07'
    for (const char of stream) server.write(char, receive)
    assert.deepEqual(reports, [['idle', 'codex'], ['blocked', 'codex', 'permission']])
    const reply = server.write('\x1b]7501;?\x1b\\', receive)
    assert.match(reply, /^\x1b\]7501;\?[:\x1b]/)
    view.write(stream, receive)
    assert.equal(reports.length, 2)
    server.write('\x1b]7501;state=working\x07\x1b]7501;state=done\x1b\\\x1b]7501;state=clear\x07', receive)
    assert.deepEqual(reports.slice(2), [['working', ''], ['done', ''], ['clear', '']])
  } finally {
    server.dispose()
    view.dispose()
  }
})

test('Codex reports idle before its startup spinner and owns status through hooks, prompts and acknowledgement', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const shell = shells[0]
  shell.process = 'codex'
  const socket = await desktopSocket()
  t.after(() => socket.destroy())
  const changes = []
  readMessages(socket, event => { if (event.event === 'agent.state') changes.push(event.state) })
  const state = async () => (await request('layout.snapshot', {})).sessions[0]
  const report = value => shell.output('\x1b]7501;state=' + value + ':app=codex\x1b\\')
  const signal = hook_event_name => sessionStart('codex', Readable.from([JSON.stringify({ hook_event_name, session_id: 'direct' })]))
  // First report arrives before either SessionStart or the foreground poll.
  report('idle')
  shell.output('\x1b]0;⠋ taesung\x07› Ask Codex to do anything')
  assert.equal((await state()).agentState, 'idle')
  await hook(pane, 'codex', 'direct', 'startup')
  assert.equal((await request('agent.lookup', { provider: 'codex', conversationId: 'direct' })).sessionId, pane.sessionId)
  shell.output('\x1b]0;⠙ taesung\x07• Working (3s • esc to interrupt)')
  assert.equal((await state()).agentVersion, 0)
  report('working')
  shell.output('\x1b]0;Action Required\x07Press enter to confirm or esc to cancel')
  await signal('PermissionRequest')
  await signal('Stop')
  assert.equal((await state()).agentState, 'running')
  report('blocked:kind=question')
  const wait = (await state()).agentWait
  assert.equal(wait.kind, 'question')
  assert.ok(wait.since > 0)
  await request('agent.seen', { sessionId: pane.sessionId, version: (await state()).agentVersion })
  assert.deepEqual((await state()).agentWait, wait)
  report('blocked:kind=permission')
  assert.equal((await state()).agentWait.kind, 'permission')
  await request('session.write', { sessionId: pane.sessionId, data: '\r' })
  await signal('Interrupt')
  assert.equal((await state()).agentState, 'waiting')
  report('working')
  assert.equal((await state()).agentWait, undefined)
  report('done')
  const done = await state()
  assert.equal(done.agentState, 'done')
  const seen = version => request('agent.seen', { sessionId: pane.sessionId, version })
  await seen(done.agentVersion)
  report('done')
  await signal('Stop')
  assert.equal((await state()).agentState, 'idle')
  report('working')
  report('error')
  await seen(done.agentVersion)
  const error = await state()
  assert.equal(error.agentState, 'error')
  await seen(error.agentVersion)
  assert.equal((await state()).agentState, 'idle')
  assert.deepEqual(changes, ['running', 'waiting', 'running', 'done', 'idle', 'running', 'error', 'idle'])
})

test('OSC 7501 follows the foreground agent, keeps Task questions and releases authority on exit', async t => {
  const { dir, shells } = fixture(t)
  const { id: taskId } = await request('task.create', { title: 'Review', projectId: dir })
  const { sessionId } = await request('tab.create', { taskId })
  const shell = shells[0]
  const state = async () => (await request('layout.snapshot', {})).sessions[0].agentState
  shell.output('\x1b]7501;state=blocked:app=codex\x07')
  assert.equal(await state(), undefined)
  shell.process = 'claude'
  shell.output('\x1b]7501;state=working:app=codex\x07')
  assert.equal(await state(), 'idle')
  shell.output('\x1b]7501;state=working:app=claude-code\x07')
  assert.equal(await state(), 'running')
  const question = await request('work.add', { taskId, sessionId, kind: 'question', summary: 'Review?' })
  const wait = async () => (await request('layout.snapshot', {})).sessions[0].agentWait
  const started = await wait()
  assert.equal(started.running, true)
  shell.output('\x1b]7501;state=blocked:app=claude-code\x07')
  assert.equal((await wait()).running, undefined)
  assert.equal((await wait()).since, started.since)
  shell.output('\x1b]7501;state=idle\x07\x1b]7501;state=working\x07')
  assert.equal(await state(), 'waiting')
  assert.equal((await wait()).running, true)
  await request('work.add', { taskId, kind: 'resolution', resolves: question.seq, summary: 'Yes' })
  assert.equal(await state(), 'running')
  shell.output('\x1b]7501;state=clear\x07\x1b]2;◐ Agent\x07')
  assert.equal(await state(), 'idle')
  shell.process = 'zsh'
  assert.equal(await state(), undefined)
  shell.process = 'claude'
  shell.output('\x1b]2;◑ Agent\x07')
  assert.equal(await state(), 'running')
})

test('implementation reserves a reporting main without inferring a running state from input', t => {
  const { dir, shells } = fixture(t)
  const manager = new SessionManager(() => {})
  manager.create({ sessionId: 's', paneId: 'p', tabId: 'tab', taskId: 'worker' }, () => {}, dir)
  const shell = shells[0]
  shell.process = 'codex'
  shell.output('\x1b]7501;state=idle:app=codex\x07')
  const dispatch = () => manager.sendReview('s', 'worker', 'Do the work', true)
  dispatch()
  assert.equal(manager.layoutSessions()[0].agentState, 'idle')
  manager.agentSignal('s', 'interrupt')
  assert.throws(dispatch, /already sent/)
  shell.output('\x1b]7501;state=working:app=codex\x07')
  assert.throws(dispatch, /finish or answer/)
  assert.equal(shell.writes.length, 1)
})

test('agent hooks send only state changes for the bound conversation and acknowledge the exact completion', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const socket = await desktopSocket()
  t.after(() => socket.destroy())
  const changes = []
  readMessages(socket, event => { if (event.event === 'agent.state') changes.push(event) })
  const state = async () => (await request('layout.snapshot', {})).sessions[0]
  shells[0].process = 'codex'
  await hook(pane, 'codex', 'main', 'startup')
  const signal = (hook_event_name, patch) => sessionStart('codex', Readable.from([JSON.stringify({
    hook_event_name, session_id: 'main', prompt: 'private text', ...patch,
  })]))
  assert.equal((await state()).agentState, 'idle')
  shells[0].output('• Working (1s • esc to interrupt)')
  await state()
  await signal('Stop', { agent_id: 'child' })
  await signal('Stop', { session_id: 'different' })
  assert.equal((await state()).agentState, 'running')
  shells[0].output('\x1b[2J\x1b[H› ')
  await signal('PermissionRequest')
  await signal('PermissionRequest')
  assert.equal((await state()).agentState, 'waiting')
  await request('session.write', { sessionId: pane.sessionId, data: '\r' })
  assert.equal((await state()).agentState, 'running')
  await signal('Stop')
  await signal('Stop')
  const first = await state()
  await request('session.write', { sessionId: pane.sessionId, data: '\r' })
  shells[0].output('\r\n• Working (2s • esc to interrupt)')
  await state()
  await signal('Stop')
  const seen = version => request('agent.seen', { sessionId: pane.sessionId, version })
  await seen(first.agentVersion)
  const latest = await state()
  assert.equal(latest.agentState, 'done')
  await seen(latest.agentVersion)
  await signal('Stop')
  shells[0].output('Working (esc to interrupt)')
  assert.equal((await state()).agentState, 'idle')
  assert.ok(changes.every(e => e.workspace === 'Workspace 1'))
  assert.deepEqual(changes.map(e => e.state), ['running', 'waiting', 'running', 'done', 'running', 'done', 'idle'])
  assert.doesNotMatch(JSON.stringify(changes), /private text/)
})

test('opening and resizing a running agent cannot acknowledge it or finish it from the composer alone', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const { sessionId } = pane
  shells[0].process = 'codex'
  await hook(pane, 'codex', 'selected', 'startup')
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const signal = hook_event_name => sessionStart('codex', Readable.from([JSON.stringify({
    hook_event_name, session_id: 'selected',
  })]))
  const state = async () => (await request('layout.snapshot', {})).sessions[0]
  const paint = text => shells[0].output('\x1b[2J\x1b[H' + text)
  await request('session.write', { sessionId, data: '\r' })
  paint('• Previous update\r\n• Working (30s • esc to interrupt)\r\n›')
  const active = await state()
  assert.equal(active.agentState, 'running')
  await request('agent.seen', { sessionId, version: active.agentVersion })
  await request('session.resize', { sessionId, cols: 56, rows: 51, width: cellWidth, height: cellHeight })
  for (const view of ['›', '• Previous update\r\n─────\r\n› Type a message\r\nusage']) {
    paint(view)
    await state()
    now += 3000
    assert.equal((await state()).agentState, 'running')
    assert.equal((await state()).agentVersion, active.agentVersion)
  }
  paint('• Working (36s • esc to interrupt)\r\n›')
  assert.equal((await state()).agentState, 'running')
  await signal('Stop')
  const done = await state()
  assert.equal(done.agentState, 'done')
  await request('agent.seen', { sessionId, version: active.agentVersion })
  assert.equal((await state()).agentState, 'done')
  await request('agent.seen', { sessionId, version: done.agentVersion })
  assert.equal((await state()).agentState, 'idle')
})

test('a settled prompt clears a hookless spinner without announcing an unread reply', async t => {
  const { dir, shells } = fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  for (const [agent, spinner, title, text] of [
    ['codex', '⠋ Agent', 'Agent', '• Previous reply\r\n›'],
    ['claude', '◐ Agent', '✳ Agent', '❯'],
  ]) {
    const { sessionId } = await request('tab.create', { cwd: dir })
    const shell = shells.at(-1)
    shell.process = agent
    const state = async () => (await request('layout.snapshot', {})).sessions.find(s => s.id === sessionId)
    shell.output('\x1b]2;' + spinner + '\x07' + text)
    const active = await state()
    assert.equal(active.agentState, 'running')
    now += 60000
    assert.equal((await state()).agentState, 'running')
    shell.output('\x1b]2;' + title + '\x07')
    await state()
    now += 3000
    shell.output('\r\nusage updated')
    assert.equal((await state()).agentState, 'running')
    now += 2000
    const idle = await state()
    assert.equal(idle.agentState, 'idle')
    assert.equal(idle.agentVersion, active.agentVersion + 1)
  }
})

test('Codex OSC activity supersedes stale permission signals and old forms without duplicate alerts', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  shells[0].process = 'codex'
  await hook(pane, 'codex', 'moving', 'startup')
  const socket = await desktopSocket()
  t.after(() => socket.destroy())
  const changes = []
  readMessages(socket, event => { if (event.event === 'agent.state') changes.push(event) })
  const signal = hook_event_name => sessionStart('codex', Readable.from([JSON.stringify({
    hook_event_name, session_id: 'moving',
  })]))
  const state = async data => {
    if (data) shells[0].output(data)
    return (await request('layout.snapshot', {})).sessions[0].agentState
  }
  const spinner = '\x1b]2;⠋ Private title\x07'
  assert.equal(await state(spinner + '›'), 'running')
  await signal('PermissionRequest')
  assert.equal(await state(), 'running')
  // Partial writes must not turn a spinner into a blocker.
  assert.equal(await state('\x1b]0;Action Req'), 'running')
  assert.equal(await state('uired\x1b\\'), 'waiting')
  await signal('PermissionRequest')
  assert.equal(await state('Press enter to confirm or esc to cancel'), 'waiting')
  // Resume without any keyboard event from the local renderer.
  assert.equal(await state(spinner), 'running')
  await signal('PermissionRequest')
  assert.equal(await state('\x1b]2;⠙ Private title\x07'), 'running')
  await signal('Stop')
  assert.equal(await state(spinner), 'done')
  assert.deepEqual(changes.map(e => e.state), ['running', 'waiting', 'running', 'done'])
  assert.doesNotMatch(JSON.stringify(changes), /Private title/)
})

test('Claude title spinners and active controls yield to a real question after the title settles', async t => {
  const { dir, shells } = fixture(t)
  await request('tab.create', { cwd: dir })
  shells[0].process = 'claude'
  const display = async data => {
    shells[0].output(data)
    return (await request('layout.snapshot', {})).sessions[0].agentState
  }
  assert.equal(await display('\x1b]0;◐ Agent\x07❯'), 'running')
  assert.equal(await display('\x1b]0;✳ Agent\x07\r\nEnter to select · arrows to navigate · Esc to cancel'), 'waiting')
  assert.equal(await display('\x1b]2;⠇ Agent\x07'), 'running')
})

test('Claude distinguishes real prompts from reminders on a completed turn', async t => {
  const { dir, shells, last } = fixture(t)
  const { id } = await request('task.create', { title: 'Linked', projectId: dir })
  const pane = await request('tab.create', { taskId: id })
  shells[0].process = 'claude'
  await hook(pane, 'claude', 'claude-id', 'startup')
  const state = async () => (await request('layout.snapshot', {})).sessions[0].agentState
  const signal = (hook_event_name, tool_name) => sessionStart('claude', Readable.from([JSON.stringify({
    hook_event_name, session_id: 'claude-id', tool_name,
  })]))
  await signal('UserPromptSubmit')
  await signal('PreToolUse', 'Read')
  assert.equal(await state(), 'running')
  await signal('PreToolUse', 'AskUserQuestion')
  assert.equal(await state(), 'waiting')
  assert.equal((await request('layout.snapshot', {})).sessions[0].agentWait.kind, 'question')
  await signal('Interrupt')
  assert.equal(await state(), 'idle')
  await signal('UserPromptSubmit')
  await contextCommand('turn', [id, '--question', 'Which\n  branch?', '--answer', 'Two options', '--action', 'Choose one', '--json'])
  assert.equal(last().question, 'Which branch?')
  assert.equal(last().action, 'Choose one')
  assert.equal(await state(), 'running')
  await signal('Stop')
  assert.equal(await state(), 'done')
  await signal('UserPromptSubmit')
  await contextCommand('turn', [id, '--question', 'Use main', '--answer', 'Updated'])
  await signal('Stop')
  assert.equal(await state(), 'done')
  const work = await request('work.show', { taskId: id })
  assert.deepEqual(work.events.filter(e => e.kind === 'turn').map(e => e.summary), ['Two options', 'Updated'])
  await assert.rejects(contextCommand('turn', [id, '--question', 'Missing answer']), /--answer/)
})

test('Codex next steps do not raise a waiting alert, while a question or approval persists until resolved', async t => {
  const { dir, shells, last } = fixture(t)
  const { id } = await request('task.create', { title: 'Munni Main', projectId: dir })
  const pane = await request('tab.create', { taskId: id })
  shells[0].process = 'codex'
  await hook(pane, 'codex', 'main', 'startup')
  const signal = hook_event_name => sessionStart('codex', Readable.from([JSON.stringify({
    hook_event_name, session_id: 'main',
  })]))
  const state = async () => (await request('layout.snapshot', {})).sessions[0]
  const reminder = () => contextCommand('turn', [id, '--question', 'How to start?', '--answer', 'Explained',
    '--action', 'Run the command locally'])
  shells[0].output('• Working (1s • esc to interrupt)')
  await reminder()
  assert.equal((await state()).agentState, 'running')
  await signal('Stop')
  const done = await state()
  assert.equal(done.agentState, 'done')
  await reminder()
  assert.equal((await state()).agentVersion, done.agentVersion)
  const work = await request('work.show', { taskId: id })
  assert.deepEqual(work.open, [])
  assert.equal(work.events.at(-1).action, 'Run the command locally')
  await request('agent.seen', { sessionId: pane.sessionId, version: done.agentVersion })
  assert.equal((await state()).agentState, 'idle')
  for (const kind of ['question', 'approval']) {
    await request('session.write', { sessionId: pane.sessionId, data: '\r' })
    await contextCommand('add', [id, '--kind', kind, '--summary', 'Proceed?', '--json'])
    const { seq } = last()
    await reminder()
    shells[0].output('\x1b]2;⠋ Agent\x07')
    assert.equal((await state()).agentState, 'waiting')
    await signal('Stop')
    assert.equal((await state()).agentState, 'waiting')
    await contextCommand('resolve', [id, String(seq), '--summary', 'Yes'])
    assert.equal((await state()).agentState, 'idle')
  }
})

test('fallback reads terminal controls without treating a foreground agent as busy or replaying old prompts', async t => {
  const { dir, shells } = fixture(t)
  await request('tab.create', { cwd: dir })
  shells[0].process = 'codex'
  const display = async text => {
    if (text) shells[0].output('\x1b[2J\x1b[H' + text)
    return (await request('layout.snapshot', {})).sessions[0].agentState
  }
  assert.equal(await display('› Type a message'), 'idle')
  assert.equal(await display('• Working (7s • esc to interrupt)\r\n›'), 'running')
  assert.equal(await display('Enter to submit answer · Tab to add notes · Esc to interrupt'), 'waiting')
  assert.equal(await display('Press enter to confirm or esc to cancel'), 'waiting')
  assert.equal(await display('Working (esc to interrupt)'), 'running')
  assert.equal(await display('Answer\r\n› Type a message'), 'running')
  await delay(525)
  assert.equal(await display(), 'done')
  shells[0].process = 'zsh'
  assert.equal(await display(), undefined)
})

test('agents can mark ordered phases independently of plan edits and commit verification', async t => {
  const { taskId, last } = await workspace(t)
  const old = await request('plan.show', { taskId })
  const phases = [{ id: 'design', title: 'Design' }, { id: 'build', title: 'Build' }]
  const updated = await request('plan.update', { taskId, plan: { ...old, phases } })
  assert.deepEqual(updated.phases.map(p => p.status), ['pending', 'pending'])
  const args = [taskId, 'design', '--revision', String(updated.revision), '--status', 'completed', '--json']
  await planCommand('phase-status', args)
  const result = last()
  assert.deepEqual(result.phases.map(p => p.status), ['completed', 'pending'])
  assert.deepEqual(result.history, updated.history)
  await assert.rejects(planCommand('phase-status', args), /revision/)
  await assert.rejects(request('plan.update', { taskId, plan: { ...result, phases: [phases[0], phases[0]] } }), /Duplicate/)
  await assert.rejects(request('plan.update', { taskId, plan: { ...result, phases: [{ ...phases[1], status: 'completed' }] } }), /phase-status/)
  const edit = await request('plan.update', { taskId, plan: { ...result, phases: [{ ...phases[0], title: 'New design' }, phases[1]] } })
  assert.equal(edit.phases[0].status, 'pending')
})

test('the skill publishes diagram views through the CLI and survives a server restart', async t => {
  const { dir, last, restart } = fixture(t)
  const { id } = await request('task.create', { title: 'Example', projectId: dir })
  const skill = readFileSync(join(__dirname, '../skills/munni-terminal/SKILL.md'), 'utf8')
  const example = skill.match(/--plan-json '([^']+)'/)[1]
  const phase = JSON.parse(example).phases[0]
  assert.ok(phase.summary && phase.pipeline.asIs.startsWith('@diagram ') && phase.pipeline.toBe.includes('@sequence '))
  const file = join(dir, 'example.json')
  await planCommand('update', [id, '--plan-json', example, '--json'])
  const saved = last()
  assert.deepEqual(saved.phases[0].pipeline, phase.pipeline)
  assert.equal(saved.phases[0].summary, phase.summary)
  restart()
  await planCommand('show', [id, '--json'])
  assert.deepEqual(last(), saved)
  const pair = JSON.parse(skill.split('### Diagrams for implementation plans')[1].split('```json\n')[1].split('\n```')[0])
  assert.match(pair.toBe, /@tree .*@table .*@end\n.* -> /s)
  const next = structuredClone(saved)
  next.phases[0].pipeline = pair
  writeFileSync(file, JSON.stringify(next))
  await planCommand('update', [id, '--file', file, '--json'])
  const changed = last()
  assert.deepEqual(changed.phases[0].pipeline, pair)
  assert.equal(changed.revision, saved.revision + 1)
  const graphic = JSON.parse(skill.split('### Diagrams for implementation plans')[1].split('```json\n')[2].split('\n```')[0])
  assert.match(graphic.toBe, /@layout flow.*@decision /s)
  const comparison = structuredClone(changed)
  comparison.phases[0].pipeline = graphic
  writeFileSync(file, JSON.stringify(comparison))
  await planCommand('update', [id, '--file', file, '--json'])
  const published = last()
  assert.deepEqual(published.phases[0].pipeline, graphic)
  const invalid = structuredClone(published)
  invalid.phases[0].pipeline.toBe = '@diagram analysis | 분석\nx | 요청\nx -> missing'
  writeFileSync(file, JSON.stringify(invalid))
  await assert.rejects(planCommand('update', [id, '--file', file, '--json']), /Unknown node/)
  await assert.rejects(request('plan.update', { taskId: id, plan: invalid }), /Unknown node/)
  restart()
  await planCommand('show', [id, '--json'])
  assert.deepEqual(last(), published)
})

test('flowchart explanations are revisioned without resetting checked work or shifting prose', async t => {
  const { taskId, api, plan, report, show } = await workspace(t)
  const phase = { id: 'save', title: 'Save', taskId: api.id, implementation: 'Keep this paragraph.',
    commitIds: ['service'], testIds: ['api'] }
  const saved = await request('plan.update', { taskId, plan: { ...plan, phases: [phase] } })
  await report('api', saved.revision)
  const done = await request('plan.phaseStatus', { taskId, phaseId: 'save', revision: saved.revision, status: 'completed' })
  const confirmed = await request('plan.confirm', { taskId, revision: done.revision })
  const pipeline = { asIs: '    [저장]\n       ↓', toBe: '    [검증]\n       ↓\n    [저장]' }
  Object.assign(confirmed.phases[0], { summary: '저장 전에 검사한다.', pipeline })
  const edited = await request('plan.update', { taskId, plan: confirmed })
  assert.equal(edited.status, 'draft')
  assert.equal(edited.phases[0].status, 'completed')
  assert.equal(edited.phases[0].implementation, phase.implementation)
  assert.equal((await show()).checks.find(c => c.id === 'api').status, 'passed')
  assert.deepEqual(assignedPlan(edited, api.id).phases[0].pipeline, pipeline)
  assert.match(edited.history.at(-1).changes.join(' '), /AS-IS .*TO-BE/)
  assert.deepEqual(await request('plan.update', { taskId, plan: edited }), edited)
  for (const change of [{ summary: ' ' }, { pipeline: [] }, { pipeline: { asIs: 'now' } },
    { pipeline: { ...pipeline, asIs: 1 } }, { pipeline: { ...pipeline, toBe: '\n  ' } },
    { pipeline: { ...pipeline, extra: 'unrecognized' } }]) {
    const invalid = structuredClone(edited)
    Object.assign(invalid.phases[0], change)
    await assert.rejects(request('plan.update', { taskId, plan: invalid }), /pipeline|phase summary/)
  }
  assert.deepEqual(await request('plan.show', { taskId }), edited)
  delete edited.phases[0].pipeline
  const removed = await request('plan.update', { taskId, plan: edited })
  assert.equal(removed.phases[0].pipeline, undefined)
  assert.match(removed.history.at(-1).changes.join(' '), /Removed AS-IS/)
})

test('detailed phase text and ownership survive edits, round trips and invalid references', async t => {
  const { taskId, api, ui, plan, report, show } = await workspace(t)
  const phases = [
    { id: 'store', title: 'Save data', implementation: 'In service.ts\n\nUse the shared store.',
      taskId: api.id, commitIds: ['service'], testIds: ['api'] },
    { id: 'editor', title: 'Submit form', implementation: 'Reuse form.ts', taskId: ui.id, commitIds: ['form'], testIds: ['ui'] },
    { id: 'verify', title: 'Verify flow', implementation: 'Exercise both routes.', testIds: ['full'] },
  ]
  const saved = await request('plan.update', { taskId, plan: { ...plan, phases } })
  assert.equal(saved.phases[0].implementation, phases[0].implementation)
  assert.deepEqual(await request('plan.show', { taskId }), saved)
  assert.deepEqual(await request('plan.update', { taskId, plan: saved }), saved)
  assert.deepEqual(assignedPlan(saved, api.id).phases.map(p => p.id), ['store'])
  for (const patch of [{ taskId: ui.id }, { taskId: 'not-real' }, { commitIds: ['unknown'] },
    { testIds: ['ui'] }, { testIds: ['unknown'] }, { commitIds: ['service', 'service'] }]) {
    const invalid = structuredClone(saved)
    Object.assign(invalid.phases[0], patch)
    await assert.rejects(request('plan.update', { taskId, plan: invalid }), /phase|different workers/i)
  }
  for (const id of ['api', 'ui', 'full']) await report(id, saved.revision)
  const updated = await request('plan.phaseStatus', { taskId, phaseId: 'store', revision: saved.revision, status: 'completed' })
  updated.phases[0].implementation = 'New instructions'
  const edit = await request('plan.update', { taskId, plan: updated, reason: 'review' })
  assert.equal(edit.phases[0].status, 'pending')
  assert.match(edit.history.at(-1).changes.join(' '), /Phase store.*implementation/)
  assert.deepEqual(edit.phases[1], saved.phases[1])
  assert.deepEqual((await show()).checks.map(c => c.status), ['stale', 'passed', 'stale'])
})

test('review sends one escaped batch to the main agent only and preserves plan revision', async t => {
  const { taskId, api, plan, shells } = await workspace(t)
  const main = await request('tab.create', { taskId })
  const child = await request('tab.create', { taskId: api.id })
  shells[0].process = 'codex'
  shells[1].process = 'claude'
  await request('layout.snapshot', {})
  const note = { section: 'task/' + api.id, title: 'API', quote: 'Old code', body: 'Use store', revision: 1 }
  const batch = { taskId, planId: plan.id, sessionId: main.sessionId, revision: plan.revision,
    comments: [note, { ...note, body: 'Why?\x1b[201~\r' }] }
  const review = override => request('plan.review', { ...batch, ...override })
  await assert.rejects(review({ sessionId: child.sessionId }), /main Codex/)
  await assert.rejects(review({ comments: [] }), /No review/)
  await assert.rejects(review({ revision: 8 }), /plan changed/)
  await request('session.write', { sessionId: main.sessionId, data: 'typing' })
  await assert.rejects(review(), /current input/)
  await request('session.write', { sessionId: main.sessionId, data: '\x03' })
  shells[0].output('\x1b[2J\x1b[HPress enter to confirm or esc to cancel')
  await request('layout.snapshot', {})
  await assert.rejects(review(), /finish or answer/)
  shells[0].output('\x1b[2J\x1b[H› Type a message')
  await request('session.write', { sessionId: main.sessionId, data: '\x03' })
  shells[0].process = 'zsh'
  await assert.rejects(review(), /main Codex/)
  shells[0].process = 'codex'
  await request('layout.snapshot', {})
  await review()
  assert.deepEqual(shells[1].writes, [])
  const prompt = shells[0].writes.at(-1)
  assert.match(prompt, /^\x1b\[200~Munni 계획 검토 요청/)
  assert.equal((prompt.match(/\x1b\[201~/g) ?? []).length, 1)
  assert.equal((prompt.match(/\r/g) ?? []).length, 1)
  assert.match(prompt, /Use store.*Why\?.*\x1b\[201~\r$/s)
  assert.deepEqual(await request('plan.show', { taskId }), plan)
})

test('review orders anchors by plan text and puts each comment under its exact lines in one paste', async t => {
  const { taskId, plan, shells } = await workspace(t)
  const main = await request('tab.create', { taskId })
  shells[0].process = 'codex'
  await request('layout.snapshot', {})
  const implementation = 'Same line\nMiddle line\nSame line\nLast line'
  plan.phases = [{ id: 'build', title: 'Build', implementation }]
  const saved = await request('plan.update', { taskId, plan })
  const comment = (start, quote, body) => ({
    revision: saved.revision, section: 'phase/build', title: 'Build', quote, body, range: { start, end: start + quote.length },
  })
  const send = comments => request('plan.review', {
    taskId, planId: plan.id, revision: saved.revision, sessionId: main.sessionId, comments,
  })
  const second = comment(implementation.lastIndexOf('Same'), 'Same line', 'Second only')
  await assert.rejects(send([{ ...second, quote: 'Different' }]), /text changed/)
  await assert.rejects(send([{ ...second, range: { start: -2, end: 4 } }]), /text changed/)
  assert.equal(shells[0].writes.length, 0)
  await send([second, comment(0, 'Same line\nMiddle line', 'Earlier\nMore\x1b[201~')])
  assert.equal(shells[0].writes.length, 1)
  const prompt = shells[0].writes[0]
  assert.match(prompt, /1–2행\n> "Same line"\n> "Middle line"\n↳ 의견 "Earlier"\n  "More\\u001b\[201~"/)
  assert.match(prompt, /Earlier.*3행 1–9열\n> "Same line"\n↳ 의견 "Second only"/s)
  assert.equal(prompt.match(/\x1b\[201~/g).length, 1)
})

test('deleting a test from a worker updates the full plan and blocks its command before spawn', async t => {
  const { removePlanTest } = require('../dist/runtime/main/plan-tests')
  const { taskId, plan, api, ui, show, dir, last, report } = await workspace(t)
  plan.phases = [
    { id: 'service-phase', title: 'Service', taskId: api.id, commitIds: ['service'], testIds: ['api'] },
    { id: 'client-phase', title: 'Client', taskId: ui.id, testIds: ['ui'] },
    { id: 'flow-phase', title: 'Flow', testIds: ['full'] },
  ]
  const draft = await request('plan.update', { taskId, plan })
  const confirmed = await request('plan.confirm', { taskId, revision: draft.revision })
  await report('api', confirmed.revision)
  const remove = { taskId, planId: plan.id, revision: confirmed.revision, testId: 'api' }
  await assert.rejects(removePlanTest(request, { ...remove, revision: 1 }), /변경/)
  await assert.rejects(removePlanTest(request, { ...remove, planId: 'different' }), /변경/)
  await assert.rejects(removePlanTest(request, { ...remove, testId: 'missing' }), /없는/)
  await removePlanTest(request, remove)
  const current = await request('plan.show', { taskId })
  assert.equal(current.status, 'draft')
  assert.equal(current.revision, confirmed.revision + 1)
  assert.deepEqual(current.tests.map(test => test.id), ['ui', 'full'])
  assert.deepEqual(current.phases.map(phase => phase.testIds), [[], ['ui'], ['full']])
  assert.deepEqual(current.prs[0].commits.find(c => c.id === 'service').testIds, [])
  assert.ok(current.history.at(-1).changes.some(c => c.includes('Removed Test api')))
  assert.ok((await show()).events.some(e => e.run?.testId === 'api'))
  assert.equal((await show()).checks.some(c => c.id === 'api'), false)
  await testCommand('list', [api.id, '--json'])
  assert.deepEqual(last(), [])
  await testCommand('list', [taskId, '--json'])
  assert.deepEqual(last().map(item => item.scenario.id), ['ui', 'full'])
  assert.ok(last().every(item => item.revision === current.revision))
  const marker = join(dir, 'must-not-run')
  const run = (id, rev) => testCommand('run', [taskId, id, '--revision', String(rev), '--json', '--',
    process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1], "ran")', marker])
  await assert.rejects(run('api', confirmed.revision), /No such test/)
  await assert.rejects(run('api', current.revision), /No such test/)
  await assert.rejects(run('ui', confirmed.revision), /current plan revision/)
  await assert.rejects(report('api', current.revision), /Unknown test/)
  await assert.rejects(request('plan.update', { taskId, plan: confirmed }), /current revision/)
  assert.equal(existsSync(marker), false)
  await run('ui', current.revision)
  assert.equal(existsSync(marker), true)
})

test('feedback on specific test IDs travels with implementation feedback and rejects changed or removed tests', async t => {
  const { testQuote } = require('../dist/runtime/shared/plan-comments')
  const { removePlanTest } = require('../dist/runtime/main/plan-tests')
  const { taskId, plan, api, shells } = await workspace(t)
  const main = await request('tab.create', { taskId })
  shells[0].process = 'codex'
  await request('layout.snapshot', {})
  const comment = { section: 'test/api', title: 'Save', revision: plan.revision,
    quote: testQuote(plan.tests[0]), body: 'Check concurrent requests' }
  const submit = (revision, comments) => request('plan.review', {
    taskId, planId: plan.id, sessionId: main.sessionId, revision, comments,
  })
  await assert.rejects(submit(1, [{ ...comment, section: 'test/ui' }]), /테스트가/)
  assert.equal(shells[0].writes.length, 0)
  await submit(1, [comment, { section: 'task/' + api.id, revision: 1, title: 'API', quote: 'Backend', body: 'Use queue' }])
  assert.equal(shells[0].writes.length, 1)
  assert.match(shells[0].writes[0], /munni plan show .*munni plan update.*Use queue.*테스트 계획 수정 · ID "api".*완료 기준 · Saved"\n↳ 의견 "Check concurrent requests"/s)
  assert.deepEqual(await request('plan.show', { taskId }), plan)
  plan.tests[0].then = 'Only one save'
  const changed = await request('plan.update', { taskId, plan })
  await assert.rejects(submit(changed.revision, [comment]), /테스트가/)
  await removePlanTest(request, { taskId, planId: plan.id, revision: changed.revision, testId: 'api' })
  await assert.rejects(submit(changed.revision + 1, [comment]), /테스트가/)
  assert.equal(shells[0].writes.length, 1)
})

test('test runner rechecks membership if deletion lands after the initial work snapshot', async t => {
  const { taskId, plan, dir } = await workspace(t)
  const { removePlanTest } = require('../dist/runtime/main/plan-tests')
  const common = require('../dist/runtime/cli/common')
  const marker = join(dir, 'removed-while-reading')
  t.mock.method(common, 'request', async (method, params) => {
    const response = await request(method, params)
    if (method === 'work.show') await removePlanTest(request, { taskId, planId: plan.id, revision: 1, testId: 'api' })
    return response
  })
  await assert.rejects(testCommand('run', [taskId, 'api', '--revision', '2', '--json', '--',
    process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1], "ran")', marker]), /current plan revision/)
  assert.equal((await request('plan.show', { taskId })).revision, 2)
  assert.equal(existsSync(marker), false)
})

test('plan launch uses the saved Tree choice in a fresh Codex PTY, preserves approval and reuses the same worker and rejects stale launches', async t => {
  const { WorkerChoices } = require('../dist/runtime/runtime/worker-choices')
  const { dir, shells, last, connect, texts } = await managedFixture(t)
  const choices = new WorkerChoices(dir)
  const { id: taskId } = await request('task.create', { title: 'Feature', projectId: dir })
  const { id: workerId } = await request('task.create', { title: 'Backend', parentTaskId: taskId })
  const { id: ui } = await request('task.create', { title: 'Client', parentTaskId: taskId })
  const main = await connect(await request('tab.create', { taskId }))
  await request('task.detach', { sessionId: main.sessionId, taskId })
  await request('task.attach', { sessionId: main.sessionId, taskId })
  const launch = (id, revision) => planCommand('launch', [taskId, id, '--revision', String(revision), '--json'])
  const suggestion = { model: 'gpt-6.2-astra', effort: 'high', reason: 'API boundary' }
  const plan = { goal: 'Feature', approach: 'Two tasks', tests: [], prs: [], phases: [
    { id: 'backend', title: 'API', tabTitle: '요청별 결과 분리', execution: suggestion },
    { id: 'client', title: 'UI', execution: { ...suggestion, model: 'gpt-6.2-sol', effort: 'medium' } },
  ] }
  const draft = await request('plan.update', { taskId, plan })
  assert.deepEqual(draft.phases[0].execution, suggestion)
  assert.equal(draft.phases[0].tabTitle, '요청별 결과 분리')
  const chosen = { model: 'gpt-6.3-astra', effort: 'xhigh' }
  choices.set(taskId, 'phase/backend', chosen)
  const worktree = join(dir, 'worktree')
  mkdirSync(worktree)
  const assigned = await request('plan.update', { taskId, plan: { ...draft,
    phases: [{ ...draft.phases[0], taskId: workerId }, { ...draft.phases[1], taskId: ui }],
    workers: [{ taskId: workerId, role: 'API', worktree }, { taskId: ui, role: 'UI' }] } })
  await assert.rejects(launch(workerId, assigned.revision), /confirmed/)
  const confirmed = await request('plan.confirm', { taskId, revision: assigned.revision })
  await assert.rejects(launch(workerId, assigned.revision), /confirmed/)
  await assert.rejects(launch(taskId, confirmed.revision), /Unknown worker/)
  assert.equal(shells.length, 1)
  assert.deepEqual(new WorkerChoices(dir).read(taskId)['phase/backend'], chosen)
  assert.deepEqual(choices.read(workerId), {})
  await launch(workerId, confirmed.revision)
  const pane = last()
  assert.equal(pane.taskId, workerId)
  assert.equal(pane.tabId, main.tabId)
  assert.equal(pane.model, chosen.model)
  assert.equal(pane.effort, chosen.effort)
  assert.equal(shells[1].options.cwd, worktree)
  assert.match(shells[1].args.at(-1), /MUNNI_CODEX_PURPOSE=worker .* --model gpt-6\.3-astra -c 'model_reasoning_effort="xhigh"' \|\| exit \$\?\n/)
  const launcher = join(dir, 'codex')
  writeFileSync(launcher, '#!/bin/sh\nexit 19\n', { mode: 0o755 })
  // Failure before codex.launch must end the worker PTY, not leave a fresh shell reserved.
  const failed = require('node:child_process').spawnSync('/bin/sh', ['-c', shells[1].args.at(-1)], {
    env: { SHELL: '/usr/bin/true', MUNNI_CLI: join(dir, 'munni') },
  })
  assert.equal(failed.status, 19)
  choices.set(taskId, 'phase/backend', null)
  assert.deepEqual(choices.read(taskId), {})
  await connect(pane, 'worker')
  await launch(workerId, confirmed.revision)
  assert.equal(last().sessionId, pane.sessionId)
  assert.equal(last().reused, true)
  assert.deepEqual(await request('plan.show', { taskId }), confirmed)
  await launch(ui, confirmed.revision)
  const { tabs, sessions } = await request('layout.snapshot', {})
  assert.equal(tabs.length, 1)
  assert.deepEqual(tabs[0].pages.map(p => [p.kind, p.page.name]), [
    ['terminal', '1'], ['terminal', '01 · 요청별 결과 분리'], ['terminal', '02 · Client'],
  ])
  assert.deepEqual(sessions.slice(1).map(s => s.name), ['Backend', 'Client'])
  assert.equal(tabs[0].pages[1].sessionId, pane.sessionId)
  assert.equal(tabs[0].primarySessionId, main.sessionId)
  assert.match(shells[2].args.at(-1), /--model gpt-6\.2-sol -c 'model_reasoning_effort="medium"'/)
  assert.equal(shells.length, 3)
  assert.ok(shells.every(shell => !shell.writes.length))
  await request('tab.addPage', { tabId: main.tabId })
  const after = (await request('layout.snapshot', {})).tabs[0]
  const expected = ['1', '01 · 요청별 결과 분리', '02 · Client', '2']
  assert.deepEqual(after.pages.map(p => p.page.name), expected)
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'layout.json'), 'utf8')).tabs[0].pages.map(p => p.page.name),
    expected)
  const work = await request('work.show', { taskId })
  assert.equal(work.nodes.find(n => n.id === workerId).tabName, expected[1])
  assert.equal(work.nodes.find(n => n.id === ui).tabName, expected[2])
})

test('invalid worker execution cannot enter a plan, an override or a shell', async t => {
  const { WorkerChoices } = require('../dist/runtime/runtime/worker-choices')
  const { dir, shells } = fixture(t)
  const { id: taskId } = await request('task.create', { title: 'Feature', projectId: dir })
  for (const choice of [{ model: 'gpt-6.3-astra; exit', effort: 'medium' },
    { model: 'gpt-6.2-astra', effort: 'low' }, { model: 'constructor', effort: 'high' }]) {
    assert.throws(() => new WorkerChoices(dir).set(taskId, 'phase/a', choice), /Unsupported Codex/)
    await assert.rejects(request('plan.update', { taskId, plan: {
      goal: 'Feature', approach: 'Check', prs: [], tests: [], phases: [
        { id: 'a', title: 'Work', execution: { ...choice, reason: 'Test' } },
      ],
    } }), /Unsupported Codex/)
  }
  assert.equal(shells.length, 0)
})

test('Tree revises multiple plans in one paste only after all revisions and the main destination are verified', async t => {
  const { taskId, api, plan, shells, show } = await workspace(t)
  const { sessionId } = await request('tab.create', { taskId })
  shells[0].process = 'codex'
  await request('layout.snapshot', {})
  const own = await request('plan.update', { taskId: api.id, plan: { goal: 'API', approach: 'Store', tests: [], prs: [] } })
  assert.deepEqual((await show()).nodes.find(n => n.id === api.id).ownPlan, { id: own.id, revision: own.revision })
  const batch = [plan, own].map(p => ({ taskId: p.taskId, planId: p.id, revision: p.revision, sessionId,
    comments: [{ section: 'task/' + api.id, title: 'API', quote: 'Text', body: 'Fix ' + p.goal, revision: p.revision }] }))
  await assert.rejects(request('plan.revise', [batch[0], { ...batch[1], revision: 10 }]), /plan changed/)
  await assert.rejects(request('plan.revise', [batch[0], { ...batch[1], sessionId: 'other' }]), /워크스페이스/)
  assert.deepEqual(shells[0].writes, [])
  await request('plan.revise', batch)
  assert.equal(shells[0].writes.length, 1)
  assert.match(shells[0].writes[0], /Munni 계획 수정 요청.*munni plan update.*Fix Save settings.*Fix API/s)
  assert.deepEqual(await request('plan.show', { taskId }), plan)
})

test('worker completion disables the Tree action without changing server delivery', async t => {
  const { taskId, api, ui, plan, shells } = await workspace(t)
  const { sessionId } = await request('tab.create', { taskId })
  shells[0].process = 'codex'
  await request('layout.snapshot', {})
  for (const task of [api, ui]) {
    await request('task.update', { taskId: task.id, revision: task.revision, patch: { status: 'completed' } })
  }
  await request('plan.implementAssigned', { taskId, planId: plan.id, sessionId, revision: plan.revision })
  assert.equal(shells[0].writes.length, 1)
  assert.match(shells[0].writes[0], /Munni 계획대로 구현 요청/)
})

test('Tree implementation sends the selected revision and launch instructions only to the idle main agent', async t => {
  const { taskId, api, plan, shells } = await workspace(t)
  const { sessionId } = await request('tab.create', { taskId })
  const child = await request('tab.create', { taskId: api.id })
  shells[0].process = 'claude'
  shells[1].process = 'codex'
  await request('layout.snapshot', {})
  const req = { taskId, planId: plan.id, sessionId, revision: plan.revision }
  await assert.rejects(request('plan.implement', { ...req, planId: 'other' }), /plan changed/)
  await assert.rejects(request('plan.implement', { ...req, revision: 2 }), /plan changed/)
  await assert.rejects(request('plan.implement', { ...req, sessionId: child.sessionId }), /main Codex/)
  assert.deepEqual(shells[1].writes, [])
  assert.deepEqual(shells[0].writes, [])
  await request('plan.implement', req)
  await assert.rejects(request('plan.implementAssigned', req), /already sent/)
  assert.equal(shells[0].writes.length, 1)
  const prompt = shells[0].writes[0]
  assert.match(prompt, /^\x1b\[200~Munni 계획대로 구현 요청.*munni plan show.*munni plan confirm.*munni plan launch.*추론 수준.*\x1b\[201~\r$/s)
  assert.ok(prompt.includes('munni plan confirm ' + taskId + ' --revision ' + plan.revision))
  assert.deepEqual(await request('plan.show', { taskId }), plan)
})

test('a real zsh command and interactive consent prompt notify the correct Munni workspace', {
  skip: !existsSync('/bin/zsh'), timeout: 12000,
}, async t => {
  const spawn = pty.spawn
  const { dir } = fixture(t)
  let shell, exited = false
  pty.spawn.mock.mockImplementationOnce((_, args, options) => {
    shell = spawn('/bin/zsh', ['-f', '-i'], {
      ...options, env: { PATH: '/usr/bin:/bin', HOME: dir, TERM: 'xterm-256color', PS1: 'test> ' },
    })
    shell.onExit(() => { exited = true })
    return shell
  })
  const events = []
  const client = new ServerClient(() => {}, event => {
    if (event.event === 'shell.state') events.push(event)
  })
  t.after(() => { client.dispose(); if (shell && !exited) shell.kill('SIGKILL') })
  await client.connect(false)
  const { paneId, sessionId } = await request('tab.create', { name: 'Notification check', cwd: dir })
  await client.request('layout.snapshot', { watch: true })
  const waitFor = async predicate => {
    for (let i = 0; i < 100; i++) {
      if (await predicate()) return
      await delay(25)
    }
    assert.fail('Timed out waiting for prompt or shell notice')
  }
  await waitFor(async () => (await request('session.read', { sessionId })).includes('\x1b[?2004h'))
  const write = data => request('session.write', { sessionId, data })
  await write('printf "test done\\n"\r')
  await waitFor(() => events.length === 1)
  await write('read -q "answer?Allow this test? [Y/n] "\r')
  await waitFor(() => events.length === 2)
  await write('n')
  await waitFor(() => events.length === 3)
  assert.deepEqual(events.map(e => e.state), ['done', 'waiting', 'done'])
  assert.ok(events.every(e => e.sessionId === sessionId && e.paneId === paneId && e.workspace === 'Notification check'))
  assert.doesNotMatch(JSON.stringify(events), /printf|Allow this test/)
  await write('exit 0\r')
  await waitFor(() => exited)
})

test('Tree implementation binds the reviewed phases once, gates both launch and dispatch, and delivers the original document', async (t) => {
  const { dir, shells, last, connect, texts } = await managedFixture(t)
  const { id: taskId } = await request('task.create', { title: 'Goal', projectId: dir })
  const main = await connect(await request('tab.create', { taskId }))
  const phases = ['read', 'write', 'api', 'client', 'worker'].map((id, index) => ({
    id,
    title: String(index + 1).padStart(2, '0') + ' · ' + id,
    summary: 'Summary ' + id,
    implementation: '## 구현 계획\n원문 ' + id + '\n\n#### 상세 구현\n세부\x1b[201~\x9b',
    execution: { model: 'gpt-6.2-astra', effort: 'high', reason: id },
    commitIds: ['commit-' + id],
    testIds: index === 2 ? ['unit', 'flow', 'local'] : [],
  }))
  const plan = {
    goal: 'Clean input',
    phases,
    approach:
      '작업 순서 · 읽기(01)와 쓰기(02)는 병행한다. 이후 API(03)를 정한다. 화면(04)과 워커(05)를 병렬로 수정한다.',
    prs: [
      {
        id: 'pr',
        title: 'PR',
        purpose: 'Purpose',
        scope: 'Scope',
        commits: phases.map((p) => ({
          id: p.commitIds[0],
          message: p.title,
          purpose: p.summary,
          plannedFiles: [p.id + '.ts'],
          changes: [p.implementation],
        })),
      },
    ],
    tests: ['unit', 'flow', 'local'].map((id) => ({
      id,
      name: id,
      type: 'Check',
      level: id === 'flow' ? 'integration' : 'unit',
      commitId: id === 'local' ? undefined : 'commit-api',
      purpose: 'why',
      given: 'condition',
      when: 'action',
      then: 'expectation',
    })),
  }
  const draft = await request('plan.update', { taskId, plan, reason: 'earlier-deleted-text' })
  const implement = { taskId, planId: draft.id, revision: draft.revision, sessionId: main.sessionId }
  await request('plan.implementAssigned', implement)
  const prompt = texts(main)[0]
  assert.match(prompt, /--assign.*plan dispatch/s)
  const dependencies = JSON.parse(prompt.match(/--dependencies '([^']+)'/)[1])
  assert.deepEqual(dependencies, { read: [], write: [], api: ['read', 'write'], client: ['api'], worker: ['api'] })
  const prepare = (revision, map) =>
    planCommand('confirm', [
      taskId,
      '--revision',
      String(revision),
      '--assign',
      '--json',
      ...(map ? ['--dependencies', JSON.stringify(map)] : []),
    ])
  await assert.rejects(prepare(draft.revision), /dependencies/)
  await assert.rejects(prepare(draft.revision, { ...dependencies, api: ['client'] }), /cycle/)
  assert.equal((await request('task.list', {})).length, 1)
  await prepare(draft.revision, dependencies)
  const assigned = last()
  assert.equal(assigned.status, 'confirmed')
  assert.equal(assigned.revision, draft.revision + 1)
  assert.equal(assigned.workers.length, 5)
  assert.equal(assigned.tests.length, 3)
  assert.deepEqual(assigned.phases[2].testIds, ['unit', 'local'])
  assert.deepEqual(
    assigned.phases.map((p) => p.implementation),
    phases.map((p) => p.implementation)
  )
  assert.deepEqual(assigned.workers[2].files, ['api.ts'])
  await assert.rejects(prepare(draft.revision, dependencies), /current revision/)
  await prepare(assigned.revision)
  assert.deepEqual(last(), assigned)
  assert.equal((await request('task.list', {})).length, 6)
  const [a, b, c, d, e] = assigned.phases.map((p) => p.taskId)
  const ctx = await request('work.show', { taskId: c })
  assert.equal(ctx.checks.find((t) => t.id === 'flow').taskId, taskId)
  assert.equal(ctx.checks.find((t) => t.id === 'local').taskId, c)
  const launch = async (id) => {
    await planCommand('launch', [taskId, id, '--revision', String(assigned.revision), '--json'])
    return connect(last(), 'worker')
  }
  const finish = (id) => request('task.update', { taskId: id, revision: 1, patch: { status: 'completed' } })
  const dispatch = (id, sessionId) =>
    planCommand('dispatch', [
      taskId,
      id,
      '--session',
      sessionId,
      '--revision',
      String(assigned.revision),
      '--json',
    ])
  await launch(a)
  await launch(b)
  await assert.rejects(launch(c), /선행 작업/)
  await finish(a)
  await assert.rejects(launch(c), /선행 작업/)
  await finish(b)
  const api = await launch(c)
  const shell = shells.at(-1)
  await assert.rejects(dispatch(d, api.sessionId), /선행 작업/)
  await assert.rejects(dispatch(c, main.sessionId), /terminal/)
  await request('session.write', { sessionId: api.sessionId, data: 'typed draft' })
  await assert.rejects(dispatch(c, api.sessionId), /draft/)
  await request('session.write', { sessionId: api.sessionId, data: '\x03' })
  await dispatch(c, api.sessionId)
  await dispatch(c, api.sessionId)
  assert.equal(texts(api).length, 1)
  assert.deepEqual(shell.writes, ['typed draft', '\x03'])
  const input = texts(api)[0]
  assert.match(input, /munni plan report/)
  assert.ok(!input.includes('\x1b[201~'))
  assert.ok(!input.includes('\x9b'))
  assert.ok(!input.includes('earlier-deleted-text'))
  const { history, ...exact } = assigned
  assert.deepEqual(JSON.parse(input.split('\n').at(-1)), exact)
  await finish(c)
  await launch(d)
  await launch(e)
  assert.equal(shells.length, 6)
  const edited = await request('plan.update', { taskId, plan: { ...assigned, goal: 'A real edit' } })
  assert.equal(edited.status, 'draft')
  await assert.rejects(dispatch(c, api.sessionId), /confirmed/)
})

test('large plan pages preserve every character and refuse a stale continuation', async (t) => {
  const { dir, last } = fixture(t)
  const { workerPrompt } = require('../dist/runtime/server/plan-review')
  const { id: taskId } = await request('task.create', { title: 'Large plan', projectId: dir })
  const draft = await request('plan.update', {
    taskId,
    plan: {
      goal: 'Long text',
      approach: '기존 조건 𠮷'.repeat(12000),
      phases: [],
      prs: [],
      tests: [],
    },
  })
  const plan = await request('plan.confirm', { taskId, revision: draft.revision })
  const prompt = workerPrompt(plan, 'child')
  assert.match(prompt, /--page 1/)
  const read = (page) =>
    planCommand('show', [taskId, '--page', String(page), '--revision', String(plan.revision), '--json'])
  let raw = ''
  for (let page = 1; ; page++) {
    await read(page)
    raw += last().text
    if (page === last().pages) break
  }
  const { history, ...original } = plan
  assert.deepEqual(JSON.parse(raw), original)
  await request('plan.update', { taskId, plan: { ...plan, approach: 'Updated' } })
  await assert.rejects(read(1), /changed/)
})

test('a completed draft can request a Dev fix from the main agent without confirming the plan', async t => {
  const { main, root, dir, shells } = await workspaceFixture(t)
  const draft = await request('plan.update', { taskId: root.id, plan: {
    goal: 'Preview', approach: 'Check', prs: [], tests: [],
    phases: [{ id: 'build', title: 'Build', dependsOn: [] }],
    groups: [{ id: 'api', title: 'API', phaseIds: ['build'], repository: dir, worktree: join(dir, 'app'), branch: 'dev', base: 'main' }],
    dev: { project: 'example', composeFile: join(dir, 'compose.yml'), services: [{ name: 'api', worktree: join(dir, 'app') }] },
  } })
  const target = { taskId: root.id, sessionId: main.sessionId, planId: draft.id, revision: draft.revision, body: '기동 실패' }
  await request('layout.snapshot', {})
  await assert.rejects(request('plan.devFix', target), /작업 완료 대기/)
  const updated = await request('plan.phaseStatus', { taskId: root.id, phaseId: 'build', status: 'completed', revision: draft.revision })
  await assert.rejects(request('plan.devFix', target), /plan changed/)
  await request('plan.devFix', { ...target, revision: updated.revision })
  assert.match(shells[0].writes[0], /Dev 환경 수정 요청.*기동 실패/s)
  assert.equal((await request('plan.show', { taskId: root.id })).status, 'draft')
})

test('group planning, worktree handoff, merge, integration test and Dev guards share the approved plan', async t => {
  const { execFileSync } = require('node:child_process')
  const { runDev } = require('../dist/runtime/main/plan-dev')
  const { testCommand } = require('../dist/runtime/cli/test-results')
  const { dir, shells, last, connect, texts } = await managedFixture(t)
  const repository = join(dir, 'repo')
  const worktree = join(dir, 'combined')
  mkdirSync(repository)
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
  git(repository, 'init', '-b', 'main')
  for (const [name, value] of Object.entries({ 'user.name': 'Test', 'user.email': 'test@example.invalid',
    'core.hooksPath': '/dev/null', 'commit.gpgsign': 'false' })) git(repository, 'config', name, value)
  git(repository, 'commit', '--allow-empty', '-m', 'base')
  const { id: taskId } = await request('task.create', { title: 'App', projectId: repository })
  const main = await connect(await request('tab.create', { taskId }))
  const phases = ['api', 'ui', 'join'].map(id => ({ id, title: 'Task ' + id, summary: 'Details ' + id,
    commitIds: ['c-' + id], dependsOn: id === 'join' ? ['api', 'ui'] : [], testIds: id === 'api' ? ['unit'] : [],
    execution: { model: 'gpt-6.3-astra', effort: id === 'join' ? 'xhigh' : 'high', reason: id } }))
  const group = { id: 'save', title: '저장', repository, worktree, base: 'main', branch: 'feature/save',
    phaseIds: ['api', 'ui', 'join'], mergePhaseId: 'join', prId: 'pr-save' }
  const dev = { project: 'dev', composeFile: join(dir, 'compose.yaml'),
    services: [{ name: 'api', worktree, paths: ['api'] }], scenarios: ['저장 결과 확인'] }
  const plan = { goal: 'Save', approach: 'Review', phases, groups: [group], dev,
    prs: [{ id: group.prId, title: '[FEAT] 저장 기능 추가', purpose: 'Save', scope: 'App',
      commits: phases.map(p => ({ id: p.commitIds[0], message: p.title, purpose: p.summary, changes: [p.title], plannedFiles: [p.id] })) }],
    tests: ['unit', 'integration'].map(id => ({ id, name: id, type: id, level: id,
      purpose: 'Save', given: 'input', when: 'submit', then: 'saved' })) }
  const update = changes => request('plan.update', { taskId, plan: { ...plan, ...changes } })
  await assert.rejects(update({ groups: [{ ...group, mergePhaseId: undefined }] }), /merge phase/)
  await assert.rejects(update({ phases: [...phases.slice(0, 2), { ...phases[2], dependsOn: ['ui'] }] }), /depend on every/)
  await assert.rejects(update({ groups: [group, { id: 'second', title: 'other', phaseIds: ['api'] }] }), /repeated/)
  await assert.rejects(update({ dev: { ...dev, services: [{ name: 'api', worktree: repository }] } }), /최종 통합/)
  await assert.rejects(update({ phases: phases.map(p => p.id === 'api' ? { ...p, commitIds: [] } : p) }), /PR commit/)
  const downstream = { id: 'later', title: '후속 작업', dependsOn: ['api'] }
  await assert.rejects(update({ phases: [...phases, downstream] }), /merged result/)
  const draft = await update({})
  const target = { taskId, sessionId: main.sessionId, planId: draft.id, revision: draft.revision }
  await request('plan.implementAssigned', target)
  assert.match(texts(main)[0], /prepare.*mergePhaseId.*integrate.*Dev 환경 배포 및 테스트/s)
  const approved = await request('plan.confirmAssigned', { taskId, revision: draft.revision })
  const { revision } = approved
  assert.deepEqual(approved.groups, [group])
  assert.deepEqual(approved.dev, dev)
  const [a, b, m] = approved.phases.map(p => p.taskId)
  assert.deepEqual(approved.workers[2].dependsOn, [a, b])
  const launch = id => planCommand('launch', [taskId, id, '--revision', String(revision), '--json'])
  const action = async (name, rev = revision) => {
    await planCommand('git', [taskId, group.id, name, '--revision', String(rev), '--json'])
    return last()
  }
  await assert.rejects(action('prepare', 1), /확정/)
  await assert.rejects(launch(a), /prepare/)
  await assert.rejects(action('publish'), /allow-push/)
  const marker = join(dir, 'must-not-run')
  const command = [process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1], "ran")', marker]
  await assert.rejects(testCommand('run', [taskId, 'unit', '--revision', String(revision), '--json', '--', ...command]), /prepare/)
  assert.equal(existsSync(marker), false)
  const setup = await action('prepare')
  assert.equal(new Set(Object.values(setup.agents).map(a => a.worktree)).size, 3)
  assert.equal((await action('prepare')).agents.api.worktree, setup.agents.api.worktree)
  git(setup.agents.api.worktree, 'switch', '-c', 'unrelated')
  await assert.rejects(launch(a), /브랜치/)
  git(setup.agents.api.worktree, 'switch', setup.agents.api.branch)
  await launch(a)
  assert.equal(shells[1].options.cwd, setup.agents.api.worktree)
  const worker = await connect(last(), 'worker')
  const { AgentLinks } = require('../dist/runtime/server/agent-links')
  const directory = t.mock.method(AgentLinks.prototype, 'directory', () => repository)
  const dispatch = () => request('plan.dispatch', { taskId, workerId: a, revision, link: main.source, sessionId: worker.sessionId })
  await assert.rejects(dispatch(), /worktree/)
  assert.equal(texts(worker).length, 0)
  directory.mock.restore()
  assert.equal((await request('session.list')).find(s => s.id === worker.sessionId).agentCwd, setup.agents.api.worktree)
  await dispatch()
  assert.equal(texts(worker).length, 1)
  assert.equal(shells[1].writes.length, 0)
  await assert.rejects(launch(m), /선행/)
  const finish = async id => {
    const { task } = await request('task.show', { taskId: id })
    return request('task.update', { taskId: id, patch: { status: 'completed' }, revision: task.revision })
  }
  for (const [phase, id] of [['api', a], ['ui', b]]) {
    const cwd = setup.agents[phase].worktree
    writeFileSync(join(cwd, phase), phase)
    git(cwd, 'add', phase)
    git(cwd, 'commit', '-m', phase)
    if (phase === 'api') {
      const { tabId } = worker
      const input = { link: worker.source, taskId: id, sha: git(cwd,'rev-parse','HEAD'),
        worktreeId: (await require('../dist/runtime/runtime/git-status').repositoryIdentity(cwd)).worktreeId }
      await request('requests.change',{action:'record',enabled:false,tabId,revision:0})
      await assert.rejects(request('commit.register',input), /recording is off/)
      await request('requests.change',{action:'record',enabled:true,tabId,revision:1})
      await assert.rejects(request('commit.register',{...input,taskId:b}))
      const result = await request('commit.register',input)
      assert.equal(result.taskId,id)
      assert.equal(result.requestId,undefined)
    }
    await finish(id)
  }
  await assert.rejects(action('merge'), /테스트/)
  await testCommand('run', [taskId, 'unit', '--revision', String(revision), '--json', '--', 'test', '-f', 'api'])
  await launch(m)
  assert.equal(last().effort, 'xhigh')
  assert.equal(shells[2].options.cwd, setup.worktree)
  assert.equal((await action('merge')).merged, true)
  await assert.rejects(action('integrate'), /완료/)
  await finish(m)
  await action('integrate')
  assert.equal(readFileSync(join(worktree, 'ui'), 'utf8'), 'ui')
  assert.equal(existsSync(join(repository, 'api')), false)
  const run = rev => runDev(request, { run: async () => 'verified' }, { ...target, action: 'deploy', revision: rev })
  await assert.rejects(run(1), /최신/)
  await assert.rejects(run(revision), /테스트/)
  await testCommand('run', [taskId, 'integration', '--group', group.id, '--revision', String(revision),
    '--json', '--', 'test', '-f', 'ui'])
  assert.equal(last().run.cwd, worktree)
  assert.equal((await action('integrate')).changed, false)
  assert.equal(await run(revision), 'verified')
  await assert.rejects(action('cleanup'), /터미널/)
  await request('plan.devFix', { ...target, revision, body: '다시 확인\x1b[201~' })
  assert.match(texts(main).at(-1), /Dev 환경 수정 요청.*다시 확인\\u001b/s)
  writeFileSync(join(worktree, 'ui'), 'changed')
  await assert.rejects(run(revision), /최종 worktree/)
  writeFileSync(join(worktree, 'ui'), 'ui')
  const gitOps = require('../dist/runtime/runtime/group-git')
  const verify = gitOps.requireIntegrated
  t.mock.method(gitOps, 'requireIntegrated', async (...args) => {
    await verify(...args)
    const { removePlanTest } = require('../dist/runtime/main/plan-tests')
    await removePlanTest(request, { taskId, planId: draft.id, revision, testId: 'integration' })
  })
  await assert.rejects(testCommand('run', [taskId, 'integration', '--group', group.id, '--revision', String(revision),
    '--json', '--', ...command]), /current plan revision/)
  assert.equal(existsSync(marker), false)
})

test('partial and unreadable layout restores preserve the exact previous file on the next save', async t => {
  const { dir, restart } = fixture(t)
  const path = join(dir, 'layout.json')
  const missing = join(dir, 'offline')
  mkdirSync(missing)
  const first = await request('tab.create', { cwd: dir })
  await request('tab.create', { cwd: missing })
  const original = readFileSync(path, 'utf8')
  rmSync(missing, { recursive: true })
  restart()
  assert.equal((await request('layout.snapshot', { watch: true })).incompleteRestore, true)
  await request('tab.rename', { tabId: first.tabId, name: 'working' })
  await request('tab.rename', { tabId: first.tabId, name: 'again' })
  const backups = () => readdirSync(dir).filter(f => f.startsWith('layout-recovery-')).map(f => readFileSync(join(dir, f), 'utf8'))
  assert.deepEqual(backups(), [original])
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).tabs[0].name, 'again')
  const future = '{"version":99,"tabs":[]}'
  writeFileSync(path, future)
  restart()
  await request('tab.create', { cwd: dir })
  assert.deepEqual(backups().sort(), [original, future].sort())
})

test('external resolutions clear only the original session after its last request', async t => {
  const { dir, shells } = fixture(t)
  const { id: taskId } = await request('task.create', { title: 'Review', projectId: dir })
  const pane = await request('tab.create', { taskId })
  shells[0].process = 'codex'
  await hook(pane, 'codex', 'ask', 'startup')
  const state = async () => (await request('layout.snapshot', {})).sessions[0].agentState
  const add = fields => request('work.add', { taskId, summary: 'Review', ...fields })
  const a = await add({ sessionId: pane.sessionId, kind: 'question' })
  const b = await add({ sessionId: pane.sessionId, kind: 'approval' })
  await add({ kind: 'resolution', resolves: a.seq, sessionId: pane.sessionId })
  assert.equal(await state(), 'waiting')
  await add({ kind: 'resolution', resolves: b.seq })
  assert.equal(await state(), 'idle')
})

test('assigning a test invalidates parent evidence and rejects a report still in flight', async t => {
  const { dir } = fixture(t)
  const { id: taskId } = await request('task.create', { title: 'Review', projectId: dir })
  const draft = await request('plan.update', { taskId, plan: {
    goal: 'Review', approach: 'Assign', phases: [{ id: 'one', title: 'First', testIds: ['test'], dependsOn: [] }],
    tests: [{ id: 'test', name: 'Unit', level: 'unit', type: 'unit', given: 'a', when: 'b', then: 'c', purpose: 'test' }], prs: [],
  } })
  const run = { planTaskId: taskId, testId: 'test', revision: draft.revision, source: 'command',
    command: ['test'], exitCode: 0, status: 'passed', cwd: dir }
  const show = () => request('work.show', { taskId })
  const record = async revision => request('test.record', { ...run, revision, since: (await show()).cursor })
  await record(draft.revision)
  const approved = await request('plan.confirmAssigned', { taskId, revision: draft.revision })
  const child = approved.workers[0].taskId
  assert.equal((await show()).checks[0].status, 'stale')
  await assert.rejects(record(draft.revision), /revision/)
  await record(approved.revision)
  assert.equal((await show()).checks[0].status, 'passed')
  const cwd = join(dir, 'new')
  mkdirSync(cwd)
  await request('task.update', { taskId: child, patch: { workingDirectory: cwd } })
  const [check] = (await show()).checks
  assert.equal(check.status, 'stale')
  assert.equal(check.last.run.cwd, dir)
})

test('large pastes apply backpressure, keep surrogate pairs intact and precede the next key', async t => {
  const { dir } = fixture(t)
  const { sessionId } = await request('tab.create', { cwd: dir })
  const chunks = []
  let busy = false
  const screens = new Screens({ async request(method, params) {
    if (method !== 'session.write') return request(method, params)
    assert.equal(busy, false)
    busy = true
    await Promise.resolve()
    chunks.push(params.data)
    busy = false
  } }, () => {})
  await screens.attach(sessionId)
  t.after(() => screens.clear())
  const input = (code, text) => screens.input(sessionId, { kind: 'key', code, text, mods: 0 })
  assert.throws(() => screens.input(sessionId, { kind: 'invalid', code: 'Text', text: 'x', mods: 0 }), /kind/)
  const text = 'a'.repeat(65535) + '😀' + 'z'.repeat(9 * 1024 * 1024)
  await Promise.all([input('Paste', text), input('Text', '!')])
  assert.equal(chunks[0].length, 65535)
  assert.equal(chunks.join(''), text + '!')
})

// Codex verifies the current API turn on both list and start.
function activeCodexTurn(t, shell) {
  const api = require('../dist/runtime/server/chat-history')
  let current
  t.mock.method(api, 'readHistory', async () => api.projectTurns(current ? [current] : []))
  return (id, text = '수정해') => {
    current = { id, status: 'interrupted', startedAt: Math.floor(Date.now()/1000), completedAt: null,
      items: [{ id: 'q', type: 'userMessage', content: [{ type: 'text', text }] }] }
    shell.output('\x1b]7501;state=working:app=codex\x1b\\')
  }
}

function trackingTicket(reply) {
  assert.equal(reply.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
  const match = reply.hookSpecificOutput.additionalContext.match(/munni request list ([a-f0-9-]+) --json/)
  assert.ok(match)
  return match[1]
}

async function beginWork(link, ticket, title, destination, kind = 'change') {
  const { revision } = await request('requests.list', { link, ticket })
  return request('requests.start', { link, ticket, revision, title, kind, ...destination })
}

test('request history defaults on per workspace, records only after agent classification and distinguishes Stop from success', async t => {
  const { dir, shells, restart, last } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const { tabId } = pane
  const other = await request('tab.create', { cwd: dir })
  shells[0].process = shells[1].process = 'codex'
  const prompt = activeCodexTurn(t, shells[0])
  const first = await hook(pane, 'codex', 'thread', 'startup')
  const show = () => request('requests.show', { tabId })
  const edit = async data => request('requests.change', { tabId, revision: (await show()).revision, ...data })
  const send = (hook_event_name, turn_id, prompt, extra) => sessionStart('codex', Readable.from([JSON.stringify({
    hook_event_name, turn_id, prompt, session_id: 'thread', transcript_path: '/sensitive/private', ...extra,
  })]))
  prompt('first', '시크릿 지시')
  assert.deepEqual(await request('requests.list', { link: pane }), { revision: 0, groups: [], items: [] })
  await send('Stop', 'first')
  assert.equal(existsSync(join(dir, 'requests')), false)
  assert.equal((await show()).enabled, true)
  assert.equal((await request('requests.show', { tabId: other.tabId })).enabled, true)
  for (const text of ['Munni 구현 위임 · 상위 Task abc', '<munni>']) {
    prompt('ignored', text)
    await assert.rejects(request('requests.list', { link: pane }))
  }
  assert.equal(await send('UserPromptSubmit', 'ignored', 'private', { agent_id: 'sub' }), undefined)
  for (const text of ['지금 작업 뭐뭐 됏어?', '지금 상태 알려줘', '코드를 어떻게 수정하는 게 좋아?', 'Why is the panel red?']) {
    prompt('question', text)
    await send('Stop', 'question')
    await assert.rejects(request('requests.list', { link: pane }))
  }
  assert.equal((await show()).items.length, 0)
  assert.equal((await show()).revision, 0)
  assert.equal(existsSync(join(dir, 'requests')), false)
  prompt('turn-a', '왜 노란 점이 보여? token=private\nattachment')
  const workflow = readFileSync(join(__dirname, '../skills/munni-work-tracking/SKILL.md'), 'utf8')
    .split('\n---\n')[1].trim()
  assert.ok(first.hookSpecificOutput.additionalContext.includes('munni-work-tracking'))
  assert.ok(first.hookSpecificOutput.additionalContext.endsWith(workflow))
  assert.doesNotMatch(first.hookSpecificOutput.additionalContext, /token=private|TICKET/)
  assert.equal((await show()).items.length, 0)
  const { requestCommand } = require('../dist/runtime/cli/requests')
  await assert.rejects(requestCommand('start', ['--title', '오류 조사', '--kind', 'investigation', '--revision', '0', '--new-group', '화면']), /list again/)
  await requestCommand('list', ['--json'])
  const catalog = last()
  assert.deepEqual(catalog, { revision: 0, groups: [], items: [] })
  await requestCommand('start', ['--title', '상태 표시 오류 조사', '--kind', 'investigation',
    '--revision', String(catalog.revision), '--new-group', '앱 화면 개선', '--json'])
  const ticket = last().id
  assert.ok(ticket)
  assert.equal(await send('UserPromptSubmit', 'turn-a', '같은 훅'), undefined)
  const item = (await show()).items[0]
  assert.equal(item.turns[0].status, 'in_progress')
  assert.equal(item.turns[0].kind, 'investigation')
  assert.equal(ticket, item.turns[0].id)
  assert.doesNotMatch(JSON.stringify(first), /노란|private/)
  await send('Stop', 'turn-a')
  assert.equal((await show()).items[0].turns[0].status, 'review')
  prompt('turn-b', 'Herdr랑은 어떻게 달라?')
  await beginWork(pane, undefined, '상태 감지 비교', { itemId: item.id }, 'investigation')
  await send('Stop', 'turn-b')
  prompt('turn-c', '수정해')
  await beginWork(pane, undefined, '상태 감지 수정', { itemId: item.id })
  const { items } = await show()
  assert.equal(items.length, 1)
  assert.equal(items[0].turns.length, 3)
  const id = items[0].turns.at(-1).id
  await assert.rejects(request('requests.update', { link: other, id, summary: 'wrong', status: 'completed' }))
  await requestCommand('update', [id, '--summary', '상태 인식 수정', '--test', 'passed', '--status', 'completed'])
  await send('Stop', 'turn-c')
  await assert.rejects(requestCommand('update', [id, '--summary', 'stale', '--status', 'completed']))
  const latestResult = (await show()).items[0].turns.at(-1)
  assert.equal(latestResult.status, 'completed')
  assert.equal(latestResult.test, 'passed')
  assert.equal(latestResult.summary, '상태 인식 수정')
  prompt('turn-d', 'README 수정해')
  await beginWork(pane, undefined, 'README 수정', { newGroup: '문서 관리' })
  await send('Interrupt', 'turn-d')
  assert.equal((await show()).items[0].turns[0].status, 'interrupted')
  assert.equal((await show()).items.length, 2)
  await assert.rejects(request('requests.change', { tabId, revision: 1, action: 'record', enabled: false }), /변경/)
  const split = await edit({ action: 'split', id: item.id, turnId: id })
  assert.equal(split.items.length, 3)
  assert.equal(split.items[0].groupId, item.groupId)
  const merged = await edit({ action: 'merge', id: split.items[0].id, target: item.id })
  assert.equal(merged.items.find(v => v.id === item.id).turns.length, 3)
  await edit({ action: 'record', enabled: false })
  assert.equal((await request('requests.show', { tabId: other.tabId })).enabled, true)
  prompt('turn-e', '꺼진 뒤의 지시')
  assert.equal((await request('requests.list', { link: pane })).enabled, false)
  assert.doesNotMatch(readFileSync(join(dir, 'requests', tabId + '.json'), 'utf8'), /private|시크릿|attachment|꺼진|sensitive/)
  assert.equal((await request('pane.current', { sessionId: pane.sessionId })).taskId, null)
  assert.deepEqual(shells[0].writes, [])
  await request('tab.close', { tabId })
  const [history] = await request('workspace.list')
  assert.equal(history.historyOnly, true)
  assert.equal((await request('workspace.open', { taskId: history.id })).tabId, tabId)
  assert.equal((await show()).items.length, 2)
  restart()
  assert.equal((await show()).items.length, 2)
  assert.equal((await show()).enabled, false)
  assert.deepEqual((await show()).groups.map(g => g.title), ['앱 화면 개선', '문서 관리'])
})

test('workspace requests isolate Claude turns, skip stale sessions and recover unfinished turns as review', async t => {
  const { dir, shells, restart } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const { tabId } = pane
  shells[0].process = 'claude'
  const show = () => request('requests.show', { tabId })
  await hook(pane, 'claude', 'claude-a', 'startup')
  const submit = session_id => sessionStart('claude', Readable.from([JSON.stringify({
    session_id, hook_event_name: 'UserPromptSubmit', prompt: '고쳐줘',
  })]))
  const existing = await submit('claude-a')
  assert.equal((await show()).items.length, 0)
  assert.doesNotMatch(existing.hookSpecificOutput.additionalContext, /munni-(terminal|work-tracking)|SKILL\.md|# Track one turn/)
  await beginWork(pane, trackingTicket(existing), '한글 입력 수정', { newGroup: '터미널' })
  await hook(pane, 'claude', 'claude-b', 'clear')
  assert.equal(await submit('claude-a'), undefined)
  await beginWork(pane, trackingTicket(await submit('claude-b')), '클릭 수정', { groupId: (await show()).groups[0].id })
  const before = await show()
  assert.equal(before.items.length, 2)
  assert.equal(before.items[0].groupId, before.items[1].groupId)
  assert.equal(before.items[1].turns[0].status, 'interrupted')
  assert.equal(before.items[0].turns[0].status, 'in_progress')
  restart()
  assert.equal((await show()).items[0].turns[0].status, 'review')
  await request('requests.change', { tabId, revision: before.revision, action: 'remove', id: before.items[0].id })
  assert.equal((await show()).items.length, 1)
})

test('a live catalog is mandatory, grouping follows user edits and completion never moves work', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const { tabId } = pane
  shells[0].process = 'codex'
  const agent = { ...pane, provider: 'codex', conversationId: 'grouping' }
  const show = () => request('requests.show', { tabId })
  const edit = async change => request('requests.change', { tabId, revision: (await show()).revision, ...change })
  await edit({ action: 'record', enabled: true })
  const submit = activeCodexTurn(t, shells[0])
  await hook(pane, 'codex', 'grouping', 'startup')
  const stop = turnId => request('agent.signal', { ...agent, signal: 'stop', turnId })
  const list = ticket => request('requests.list', { link: pane, ticket })
  const report = id => request('requests.update', { link: pane, id, status: 'completed', summary: '작업 완료' })
  submit('a')
  const { id: a } = await beginWork(pane, undefined, '아이콘 변경', { newGroup: '앱 화면 개선' })
  await report(a)
  await stop('a')
  const { groups: [ui], items: [icon] } = await show()
  submit('b')
  const { id: b } = await beginWork(pane, undefined, '설치 예시 추가', { newGroup: '문서' })
  await stop('a')
  await report(b)
  await stop('b')
  submit('c')
  const snapshot = await list()
  const start = (revision, dest) => request('requests.start', { link: pane, title: '패널 배치 수정', kind: 'change', revision, ...dest })
  assert.equal(snapshot.groups.length, 2)
  assert.equal(snapshot.items.find(i => i.id === icon.id).status, 'completed')
  assert.doesNotMatch(JSON.stringify(snapshot), /작업 완료|conversationId|sessionId|thread/)
  await edit({ action: 'renameGroup', id: ui.id, title: '사용자 인터페이스' })
  await assert.rejects(start(snapshot.revision, { groupId: ui.id }), /list again/)
  await assert.rejects(start((await show()).revision, { groupId: ui.id }), /list again/)
  const current = await list()
  assert.equal(current.groups[0].title, '사용자 인터페이스')
  await assert.rejects(start(current.revision, { newGroup: '사용자  인터페이스' }), /기존 그룹/)
  await assert.rejects(start(current.revision, { groupId: 'other-workspace' }), /그룹/)
  await assert.rejects(start(current.revision, { groupId: ui.id, itemId: icon.id }))
  const { id: c } = await start(current.revision, { groupId: ui.id })
  await assert.rejects(start(current.revision, { groupId: ui.id }))
  const panel = (await show()).items[0]
  assert.equal(panel.groupId, ui.id)
  assert.equal(panel.turns.length, 1)
  await edit({ action: 'createGroup', title: '레이아웃', itemId: panel.id })
  const layout = (await show()).groups.at(-1)
  await edit({ action: 'status', id: panel.id, status: 'blocked' })
  await edit({ action: 'rename', id: panel.id, title: '사용자가 정한 제목' })
  await report(c)
  await stop('c')
  submit('d')
  const after = await list()
  const moved = after.items.find(i => i.id === panel.id)
  assert.equal(moved.title, '사용자가 정한 제목')
  assert.equal(moved.groupId, layout.id)
  assert.equal(moved.status, 'blocked')
  await beginWork(pane, undefined, '아이콘 테스트', { itemId: icon.id }, 'operation')
  await stop('d')
  assert.equal((await show()).items.find(i => i.id === icon.id).turns.length, 2)
  await edit({ action: 'move', id: panel.id, groupId: ui.id })
  await edit({ action: 'removeGroup', id: ui.id })
  const board = await show()
  assert.equal(board.items.length, 3)
  assert.equal(board.items.find(i => i.id === panel.id).groupId, undefined)
  assert.equal(board.items.find(i => i.id === icon.id).groupId, undefined)
  const task = await request('task.create', { title: '패널 개선', projectId: dir, link: pane, requestId: c })
  assert.equal((await show()).items.find(i => i.id === panel.id).turns[0].taskId, task.id)
  assert.equal((await request('pane.current', { sessionId: pane.sessionId })).taskId, task.id)
})

test('Claude tickets cannot be reused across workspaces, after opt-out or for discussion-only entries', async t => {
  const { dir, shells } = fixture(t)
  const a = await request('tab.create', { cwd: dir })
  const b = await request('tab.create', { cwd: dir })
  shells[0].process = shells[1].process = 'claude'
  async function prepare(link, conversationId) {
    await request('requests.change', { tabId: link.tabId, revision: 0, action: 'record', enabled: true })
    await hook(link, 'claude', conversationId, 'startup')
    return (await request('agent.signal', { ...link, conversationId, signal: 'submit', provider: 'claude' })).ticket
  }
  const ticket = await prepare(a, 'alpha')
  const other = await prepare(b, 'beta')
  await assert.rejects(request('requests.list', { link: b, ticket }))
  await assert.rejects(beginWork(a, ticket, '그냥 질문', { newGroup: '대화' }, 'discussion'))
  await request('requests.change', { tabId: a.tabId, revision: 1, action: 'record', enabled: false })
  await request('requests.change', { tabId: a.tabId, revision: 2, action: 'record', enabled: true })
  await assert.rejects(request('requests.list', { link: a, ticket }))
  await beginWork(b, other, '문서 검색', { newGroup: '문서' }, 'investigation')
  assert.equal((await request('requests.show', { tabId: a.tabId })).groups.length, 0)
})

test('legacy request history remains ungrouped until moved by the user', async t => {
  const { dir } = fixture(t)
  const { tabId } = await request('tab.create', { cwd: dir })
  mkdirSync(join(dir, 'requests'))
  const old = { id: 'old', title: '기존 기록', turns: [{ id: 'one', kind: 'discussion', status: 'completed' }] }
  writeFileSync(join(dir, 'requests', tabId + '.json'), JSON.stringify({ tabId, revision: 8, enabled: true, items: [old] }))
  const board = await request('requests.show', { tabId })
  assert.deepEqual(board.groups, [])
  assert.deepEqual(board.items, [old])
  const moved = await request('requests.change', { tabId, revision: 8, action: 'createGroup', title: '이전 작업', itemId: old.id })
  assert.equal(moved.items[0].groupId, moved.groups[0].id)
  assert.deepEqual(moved.items[0].turns, old.turns)
})

test('Git observations only include newly dirty paths in the verified directory, even for a fast turn', async t => {
  const { dir, shells } = fixture(t)
  const cwd = join(dir, 'project')
  mkdirSync(cwd)
  require('node:child_process').execFileSync('git', ['init', '-q', cwd])
  writeFileSync(join(cwd, 'old.txt'), 'existing')
  const pane = await request('tab.create', { cwd })
  const { tabId } = pane
  shells[0].process = 'codex'
  const submit = activeCodexTurn(t, shells[0])
  const agent = { ...pane, provider: 'codex', conversationId: 'git' }
  await request('agent.bind', { ...agent, cwd, source: 'startup' })
  await request('requests.change', { tabId, revision: 0, action: 'record', enabled: true })
  submit('first')
  await beginWork(pane, undefined, '파일 수정', { newGroup: '작업 이력' })
  writeFileSync(join(cwd, 'new file.txt'), 'private file contents')
  await request('agent.signal', { ...agent, signal: 'stop' })
  let turn
  for (let i = 0; i < 100; i++) {
    turn = (await request('requests.show', { tabId })).items[0].turns[0]
    if (turn.git) break
    await delay(20)
  }
  assert.equal(turn.status, 'review')
  assert.deepEqual(turn.git.files, ['new file.txt'])
  assert.equal(turn.git.count, 1)
  assert.doesNotMatch(JSON.stringify(turn), /private file contents|old.txt/)
})

test('viewing default recording settings does not save an empty workspace on close', async t => {
  const { dir } = fixture(t)
  const { tabId } = await request('tab.create', { cwd: dir })
  assert.equal((await request('requests.show', { tabId })).enabled, true)
  await request('tab.close', { tabId })
  assert.deepEqual(await request('workspace.list'), [])
  assert.equal(existsSync(join(dir, 'requests')), false)
})

test('a voluntary exit of the last shell preserves an opted-in workspace without replaying a command', async t => {
  const { dir, shells } = fixture(t)
  const { tabId } = await request('tab.create', { cwd: dir })
  await request('requests.change', { tabId, revision: 0, action: 'record', enabled: true })
  shells[0].exit({ exitCode: 0 })
  const [history] = await request('workspace.list')
  assert.equal(history.historyOnly, true)
  assert.equal((await request('workspace.open', { taskId: history.id })).tabId, tabId)
  assert.deepEqual(shells[1].writes, [])
  assert.equal((await request('requests.show', { tabId })).enabled, true)
})

test('quick chat requires a verified idle composer and uses hooks without persisting prompts', async t => {
  const { dir, shells, restart } = fixture(t)
  const tab = await request('tab.create', { cwd: dir })
  const { tabId } = tab
  await assert.rejects(request('quick.create', { tabId, agent: 'codex; sh' }))
  await assert.rejects(request('quick.show', tab))
  const pane = await request('quick.create', { tabId, agent: 'codex' })
  const shell = shells.at(-1)
  assert.equal(shells[0].options.env.MUNNI_QUICK_SESSION, undefined)
  assert.equal(shell.options.env.MUNNI_QUICK_SESSION, '1')
  assert.match(shell.args.at(-1), /^codex --no-daemon\n/)
  assert.equal(shell.options.cwd, dir)
  const show = () => request('quick.show', pane)
  assert.equal((await show()).state, 'starting')
  shell.process = 'codex'
  shell.output('secret log\r\n› ')
  await assert.rejects(request('quick.send', { ...pane, text: 'bad', conversation: 'no' }))
  const previous = process.env.MUNNI_QUICK_SESSION
  t.after(() => {
    if (previous === undefined) delete process.env.MUNNI_QUICK_SESSION
    else process.env.MUNNI_QUICK_SESSION = previous
  })
  process.env.MUNNI_QUICK_SESSION = '1'
  process.env.MUNNI_SESSION_ID = pane.sessionId
  process.env.MUNNI_PANE_ID = pane.paneId
  const call = (hook_event_name, patch) => sessionStart('codex', Readable.from([JSON.stringify({
    session_id: 'quick-one', hook_event_name, turn_id: 'turn1', ...patch,
  })]))
  await call('SessionStart')
  const { conversation, state } = await show()
  assert.equal(state, 'ready')
  const prompt = '한글 질문\n두 번째 줄'
  const api = require('../dist/runtime/server/chat-history')
  const saved = api.projectTurns([{ id: 'turn1', status: 'completed', items: [
    { type: 'userMessage', id: 'u', content: [{ type: 'text', text: prompt }] },
    { type: 'agentMessage', id: 'a', phase: 'final_answer', text: '완료했어요.' },
  ] }])
  t.mock.method(api, 'readHistory', async id => id === 'quick-one' ? saved : api.projectTurns([]))
  const input = { ...pane, text: prompt, conversation }
  for (const change of [{ tabId: 'other' }, { paneId: 'other' }, { text: '\x1b[201~\r' }, { text: '  ' }]) {
    await assert.rejects(request('quick.send', { ...input, ...change }))
  }
  assert.equal(shell.writes.length, 0)
  await request('quick.send', input)
  assert.deepEqual(shell.writes, ['\x1b[200~' + prompt + '\x1b[201~\r'])
  await assert.rejects(request('quick.send', input))
  shell.output('\r\n• Working (1s • esc to interrupt)')
  assert.equal((await show()).state, 'running')
  shell.output('\x1b[2J\x1b[H› ')
  await call('PermissionRequest')
  assert.equal((await show()).state, 'waiting')
  await assert.rejects(request('quick.send', input))
  await call('Stop', { last_assistant_message: 'ignored hook' })
  await call('Stop', { last_assistant_message: 'ignored hook' })
  assert.deepEqual((await show()).messages, saved.messages)
  assert.equal((await show()).pending, false)
  assert.doesNotMatch(readFileSync(join(dir, 'layout.json'), 'utf8'), /한글 질문|완료했어요/)
  assert.equal((await request('requests.show', { tabId })).items.length, 0)
  await request('session.write', { sessionId: pane.sessionId, data: 'draft' })
  await assert.rejects(request('quick.send', input))
  await request('session.write', { sessionId: pane.sessionId, data: '\x15' })
  await call('SessionStart', { session_id: 'quick-two', source: 'resume' })
  assert.deepEqual((await show()).messages, [])
  await assert.rejects(request('quick.send', input))
  restart()
  const restored = (await request('layout.snapshot', {})).sessions.find(s => s.paneId === pane.paneId)
  assert.equal(restored.quick, true)
  assert.match(shells.at(-1).args.at(-1), /codex --no-daemon resume 'quick-two'/)
})

test('quick Claude session restores only a matching local transcript and refuses a shell after exit', async t => {
  const { shells, dir } = fixture(t)
  const { tabId } = await request('tab.create', { cwd: dir })
  const pane = await request('quick.create', { tabId, agent: 'claude' })
  const shell = shells.at(-1)
  assert.match(shell.args.at(-1), /^claude\n/)
  shell.process = 'claude'
  shell.output('❯ ')
  const original = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = dir
  t.after(() => {
    if (original === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = original
  })
  mkdirSync(join(dir, 'projects'))
  const transcriptPath = join(dir, 'projects', 'saved.jsonl')
  const user = JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } })
  writeFileSync(transcriptPath, user)
  const { readTranscript } = require('../dist/runtime/server/quick-transcript')
  const agent = { ...pane, provider: 'claude', conversationId: 'saved', source: 'resume', transcriptPath }
  writeFileSync(join(dir, 'saved.jsonl'), user)
  assert.deepEqual(await readTranscript(agent, join(dir, 'saved.jsonl')), [])
  assert.deepEqual(await readTranscript({ ...agent, conversationId: 'other' }, transcriptPath), [])
  await request('agent.bind', agent)
  const show = () => request('quick.show', pane)
  for (let i = 0; i < 50 && !(await show()).messages.length; i++) await delay(10)
  const { messages, conversation } = await show()
  assert.deepEqual(messages, [{ role: 'user', text: 'hello' }])
  shell.process = 'zsh'
  await assert.rejects(request('quick.send', { ...pane, conversation, text: 'no' }))
  assert.deepEqual(shell.writes, [])
})

test('new Codex can defer its hook until first send, then restore without submitting another message', async t => {
  const { dir, shells, restart } = fixture(t)
  const tab = await request('tab.create', { cwd: dir })
  const pane = await request('quick.create', { tabId: tab.tabId, agent: 'codex' })
  const shell = shells.at(-1)
  shell.process = 'codex'
  shell.output('›⠁Ask Codex to do anything')
  const { conversation, state } = await request('quick.show', pane)
  assert.equal(state, 'ready')
  const input = { ...pane, text: 'one', conversation }
  await request('quick.send', input)
  await assert.rejects(request('quick.send', input))
  const original = process.env.CODEX_HOME
  process.env.CODEX_HOME = dir
  t.after(() => {
    if (original === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = original
  })
  mkdirSync(join(dir, 'sessions'))
  const api = require('../dist/runtime/server/chat-history')
  const saved = api.projectTurns([{ id: 'actual-turn', status: 'completed', items: [
    { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'one' }] },
    { type: 'agentMessage', id: 'a', phase: 'final_answer', text: 'two' },
  ] }])
  const expected = saved.messages
  let stored = false
  const reads = t.mock.method(api, 'readHistory', async () => stored ? saved : api.projectTurns([]))
  const transcriptPath = join(dir, 'sessions', 'rollout-test-chat.jsonl')
  const agent = { ...pane, provider: 'codex', conversationId: 'chat', source: 'startup', transcriptPath }
  await request('agent.bind', agent)
  stored = true
  await request('agent.signal', { ...agent, signal: 'stop', quickText: 'not the answer' })
  assert.deepEqual((await request('quick.show', pane)).messages, expected)
  assert.equal((await request('quick.show', pane)).pending, false)
  assert.ok(reads.mock.calls.every(call => call.arguments[3] === true))
  writeFileSync(transcriptPath, [
    { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'one' }] } },
    { type: 'item_completed', item: { type: 'AgentMessage', phase: 'commentary', content: [{ type: 'Text', text: 'secret' }] } },
    { type: 'item_completed', item: { type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'Text', text: 'two' }] } },
    { type: 'task_complete', last_agent_message: 'two' },
  ].map(payload => JSON.stringify({ type: 'event_msg', payload })).join('\n'))
  restart()
  const resumed = shells.at(-1)
  resumed.process = 'codex'
  resumed.output('› ')
  const writer = require('../dist/runtime/runtime/codex-writer')
  const verify = t.mock.method(writer, 'codexOwnsThread', async (pid, id) => pid === resumed.pid && id === 'chat')
  const snapshot = await request('layout.snapshot', {})
  const target = { ...pane, sessionId: snapshot.sessions.find(s => s.quick).id }
  assert.equal(verify.mock.callCount(), 1)
  const show = () => request('quick.show', target)
  for (let i = 0; i < 50 && !(await show()).messages.length; i++) await delay(10)
  assert.deepEqual((await show()).messages, expected)
  assert.notEqual((await show()).conversation, conversation)
  assert.deepEqual(resumed.writes, [])
})

test('implementation delivery refreshes Context, persists through progress and expires on content edits', async t => {
  const { taskId, plan, shells, show, restart } = await workspace(t)
  const { sessionId } = await request('tab.create', { taskId })
  const req = { taskId, planId: plan.id, sessionId, revision: plan.revision }
  const before = (await show()).cursor
  await assert.rejects(request('plan.implementAssigned', req))
  assert.equal((await show()).cursor, before)
  shells[0].process = 'codex'
  await request('layout.snapshot', {})
  const socket = await desktopSocket()
  t.after(() => socket.destroy())
  const changes = []
  readMessages(socket, event => { if (event.event === 'work.changed') changes.push(event.taskId) })
  await request('plan.implementAssigned', req)
  const delivered = await show()
  assert.deepEqual(changes, [taskId])
  assert.equal(delivered.nodes[0].implementation.sessionId, sessionId)
  assert.equal(delivered.nodes[0].planStatus, 'draft')
  const confirmed = await request('plan.confirm', { taskId, revision: plan.revision })
  assert.equal((await show()).nodes[0].implementation.planRevision, plan.revision)
  await request('work.add', { taskId, kind: 'decision', summary: 'Keep isolated', reason: 'Avoid conflicts' })
  await request('work.add', { taskId, kind: 'progress', summary: 'Run checks', next: 'Verify results' })
  restart()
  const recovered = (await show()).nodes[0]
  assert.equal(recovered.implementation.planId, plan.id)
  assert.equal(recovered.lastUpdate.next, 'Verify results')
  assert.equal(recovered.lastDecision.reason, 'Avoid conflicts')
  await request('plan.update', { taskId, revision: confirmed.revision, plan: { ...confirmed, goal: 'Revised scope' } })
  const next = await show()
  assert.equal(next.nodes[0].implementation, undefined)
  assert.equal(next.nodes[0].planStatus, 'draft')
  assert.equal(next.events.filter(e => e.kind === 'implementation').length, 1)
})

test('t-replay, t-owner, t-reorganize: verify commits in the live caller, preserve concurrent edits and follow turns', async t => {
  const { dir, shells } = fixture(t)
  const cwd = join(dir,'project')
  mkdirSync(cwd)
  const git = (...args) => require('node:child_process').execFileSync('git',['-C',cwd,...args],{encoding:'utf8'}).trim()
  git('init','-q')
  git('config','user.name','Test')
  git('config','user.email','test@example.org')
  const create = title => {
    writeFileSync(join(cwd,'a'),title)
    git('add','a')
    git('commit','-qm',title)
    return git('rev-parse','HEAD')
  }
  const pane = await request('tab.create',{cwd})
  const {tabId} = pane
  const show = () => request('requests.show',{tabId})
  const change = async edit => request('requests.change',{tabId,revision:(await show()).revision,...edit})
  shells[0].process = 'codex'
  const submit = activeCodexTurn(t, shells[0])
  let count = 0
  const agent = {...pane,provider:'codex',conversationId:'commit'}
  await request('agent.bind',{...agent,cwd,source:'startup'})
  await change({action:'record',enabled:true})
  const begin = async dest => {
    submit('turn' + ++count)
    return (await beginWork(pane,undefined,'작업',dest)).id
  }
  const a = await begin({newGroup:'개발'})
  const sha = create('기능 추가 https://name:secret@example.org')
  const { repositoryIdentity } = require('../dist/runtime/runtime/git-status')
  const { worktreeId } = await repositoryIdentity(cwd)
  const register = (requestId,sha,extra) => request('commit.register',{link:pane,requestId,sha,worktreeId,...extra})
  const item=(await show()).items[0]
  await assert.rejects(register(a,sha.slice(0,7)))
  await assert.rejects(register(a,git('rev-parse','HEAD:a')))
  await assert.rejects(register(a,sha,{worktreeId:'other'}))
  await assert.rejects(register(a,sha,{link:{...pane,paneId:'bad'}}))
  await assert.rejects(register(a,sha,{taskId:'bad'}))
  const rev=(await show()).revision
  const [one,two]=await Promise.all([register(a,sha),register(a,sha)])
  process.env.MUNNI_SESSION_ID = pane.sessionId
  process.env.MUNNI_PANE_ID = pane.paneId
  const { commitCommand } = require('../dist/runtime/cli/commit')
  const args = ['--request',a,'--sha',sha,'--json']
  await commitCommand('register',args,cwd)
  await assert.rejects(commitCommand('register',[...args,'--task','other'],cwd))
  await assert.rejects(commitCommand('register',[...args,'--worktree','wrong'],cwd))
  assert.deepEqual(one,two)
  assert.equal((await show()).revision,rev+1)
  assert.equal(one.title,'기능 추가')
  const sha2=create('보완')
  await register(a,sha2)
  await request('agent.signal',{...agent,signal:'stop'})
  await assert.rejects(register(a,sha2))
  const b=await begin({itemId:item.id})
  await assert.rejects(register(b,sha),/already/)
  const sha3=create('검토')
  await register(b,sha3)
  const split=await change({action:'split',id:item.id,turnId:b})
  assert.deepEqual(split.commitLinks.map(l=>l.requestId),[a,a,b])
  const merged=await change({action:'merge',id:split.items[0].id,target:item.id})
  assert.equal(merged.commitLinks.length,3)
  const { RequestStore }=require('../dist/runtime/server/request-store')
  assert.deepEqual(new RequestStore(join(dir,'requests'),()=>{}).show(tabId).commitLinks,merged.commitLinks)
  const last=create('나중')
  const rejected=assert.rejects(register(b,last))
  await change({action:'rename',id:item.id,title:'편집'})
  await change({action:'record',enabled:false})
  await rejected
  assert.equal((await show()).items[0].title,'편집')
  assert.equal((await show()).commitLinks.length,3)
  assert.equal((await change({action:'remove',id:item.id})).commitLinks.length,0)
  assert.equal(git('rev-parse','HEAD'),last)
})

test('history limits remove only expired turn links, keep the latest 500 worker reports, and clean deleted Tasks', async t => {
  const {dir}=fixture(t)
  const {RequestStore}=require('../dist/runtime/server/request-store')
  const folder=join(dir,'history')
  mkdirSync(folder)
  const store=new RequestStore(folder,()=>{})
  const tabId='local'
  const base={repoId:'a'.repeat(64),repository:'app',title:'commit',time:1}
  const hash=n=>n.toString(16).padStart(40,'0')
  const turns=Array.from({length:500},(_,i)=>({id:'t'+i,at:i,status:'completed',sessionId:'old'}))
  const tasks=Array.from({length:500},(_,i)=>({...base,taskId:'worker',sha:hash(i+10)}))
  writeFileSync(join(folder,tabId+'.json'),JSON.stringify({tabId,enabled:true,revision:1,groups:[],
    items:[{id:'old',title:'history',turns}],commitLinks:[{...base,requestId:'t0',sha:hash(1)},...tasks]}))
  const agent={provider:'codex',conversationId:'live'}
  const {ticket}=store.prepare(tabId,'s',agent)
  const {revision}=store.list('s',ticket,null)
  await store.start({ticket,revision,link:{sessionId:'s'},kind:'change',title:'새 지시',newGroup:'최근'},null,dir,'codex')
  assert.equal(store.show(tabId).commitLinks.length,500)
  assert.ok(!store.show(tabId).commitLinks.some(l=>l.requestId==='t0'))
  assert.throws(()=>store.register(tabId,'s',{...base,taskId:'worker',sha:hash(999)}))
  store.register(tabId,'other',{...base,taskId:'worker',sha:hash(999)})
  assert.equal(store.show(tabId).commitLinks.length,500)
  assert.equal(store.show(tabId).commitLinks[0].sha,hash(11))
  store.removeTask('worker')
  assert.deepEqual(store.show(tabId).commitLinks,[])
})

test('outcome belongs to verified root Main and content, survives follow-ups, expires on new implementation', async t => {
  const {taskId,api,ui,show,plan,shells}=await workspace(t)
  const main = await request('tab.create',{taskId})
  const worker = await request('tab.create',{taskId:api.id})
  const links=[main,worker].map((pane,index)=>({...pane,agent:{provider:'codex',conversationId:'participant-'+index}}))
  for(const [i,link] of links.entries()) {
    shells[i].process='codex'
    shells[i].output('› ')
    await request('agent.bind',{ ...link,...link.agent,source:'startup' })
  }
  const add = (link,patch={})=>request('work.add',{taskId,link,sessionId:link.sessionId,kind:'outcome',planId:plan.id,
    planRevision:plan.history.at(-1).revision,summary:'result',...patch})
  await assert.rejects(add(links[0]))
  await request('plan.implement', {taskId,planId:plan.id,revision:plan.revision,sessionId:main.sessionId})
  await request('plan.confirm',{taskId,revision:plan.revision})
  await request('task.update',{taskId:api.id,revision:api.revision,patch:{status:'completed'}})
  await assert.rejects(add(links[0]))
  await request('task.update',{taskId:ui.id,revision:ui.revision,patch:{status:'completed'}})
  await assert.rejects(add(links[1]))
  await assert.rejects(add(links[1],{taskId:api.id}))
  await assert.rejects(add(links[0],{planRevision:999}))
  await assert.rejects(add(links[0],{link:undefined}))
  const result=await add(links[0])
  await assert.rejects(add(links[0],{summary:'unrelated follow-up'}), /already recorded/)
  for(let i=0;i<155;i++) await request('work.add',{taskId,kind:'turn',question:'follow up',summary:'check'})
  await request('work.add',{taskId:api.id,kind:'progress',summary:'worker report'})
  const work=await show()
  assert.equal(work.nodes[0].outcome.seq,result.seq)
  assert.equal(work.conversations.length,150)
  const prior=await request('work.show',{taskId,before:work.conversations[0].seq})
  assert.equal(prior.events.filter(e=>e.kind==='turn').length,5)
  await request('work.add',{taskId:api.id,kind:'change',summary:'new behavior'})
  assert.equal((await show()).nodes[0].outcome,undefined)
  const replacement=await add(links[0],{summary:'new result'})
  assert.equal((await show()).nodes[0].outcome.seq,replacement.seq)
})

test('ordinary Codex uses verified history; delayed stop is retried without duplicating either window',async t=>{
  const {dir,shells}=fixture(t)
  const pane=await request('tab.create',{cwd:dir})
  const api=require('../dist/runtime/server/chat-history')
  const turns=[]
  const read=t.mock.method(api,'readHistory',async()=>api.projectTurns(turns))
  const agent={...pane,provider:'codex',conversationId:'ordinary'}
  const signal=(signal,turnId='actual')=>request('agent.signal',{...agent,signal,turnId,quickText:'ignored'})
  const show=()=>request('chat.read',{...pane,main:true})
  shells[0].process='codex'
  shells[0].output('› ')
  await request('agent.bind',{ ...agent,source:'startup' })
  await assert.rejects(request('chat.read',{...pane,main:false}))
  await signal('stop')
  const count=read.mock.callCount()
  await signal('stop')
  assert.equal(read.mock.callCount(),count)
  assert.deepEqual((await show()).messages,[])
  turns.unshift({id:'actual',status:'completed',items:[{type:'userMessage',id:'q',content:[{type:'text',text:'saved'}]},
    {type:'agentMessage',id:'a',phase:'final_answer',text:'answer'}]})
  await delay(280)
  const result=await show()
  assert.equal(result.complete.turnId,'actual')
  assert.deepEqual(result.messages.map(m=>m.text),['saved','answer'])
  const send=()=>request('chat.send',{...pane,main:true,conversation:result.conversation,text:'chat'})
  await request('session.write',{sessionId:pane.sessionId,data:'ㄴㄴㄴ'})
  await assert.rejects(send())
  shells[0].process='sh'
  await assert.rejects(send())
  assert.deepEqual(shells[0].writes,['ㄴㄴㄴ'])
})

test('chat stop targets one live Codex run, even while a delayed status still says working', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const shell = shells[0]
  const api = require('../dist/runtime/server/chat-history')
  t.mock.method(api, 'readHistory', async () => api.projectTurns([]))
  shell.process = 'codex'
  shell.output('› ')
  const report = state => shell.output('\x1b]7501;state=' + state + ':app=codex\x07')
  const read = () => request('chat.read', { ...pane, main: true })
  const { conversation } = await read()
  const target = { ...pane, main: true, conversation }
  const stop = patch => request('chat.stop', { ...target, ...patch })
  await request('chat.send', { ...target, text: '첫 질문', sendId: 'first' })
  assert.equal((await read()).stopVersion, undefined)
  await assert.rejects(stop({}))
  report('working')
  const { stopVersion } = await read()
  assert.equal(typeof stopVersion, 'number')
  for (const patch of [{ paneId: 'another' }, { tabId: 'another' }, { main: false }, { conversation: 'stale' }]) {
    await assert.rejects(stop({ stopVersion, ...patch }))
  }
  await stop({ stopVersion })
  await assert.rejects(stop({ stopVersion }))
  report('idle')
  await request('agent.bind', { ...pane, provider: 'codex', source: 'startup', conversationId: 'bound' })
  report('working')
  const next = await read()
  assert.equal(next.conversation, conversation)
  assert.notEqual(next.stopVersion, stopVersion)
  await assert.rejects(stop({ stopVersion }))
  report('blocked:kind=permission')
  await assert.rejects(stop({ stopVersion: next.stopVersion }))
  report('working')
  const last = await read()
  shell.process = 'zsh'
  await assert.rejects(stop({ stopVersion: last.stopVersion }))
  assert.deepEqual(shell.writes, ['\x1b[200~첫 질문\x1b[201~\r', '\x03'])
})

test('a quick Claude chat can interrupt its own working PTY without closing it', async t => {
  const { dir, shells } = fixture(t)
  const { tabId } = await request('tab.create', { cwd: dir })
  const pane = await request('quick.create', { tabId, agent: 'claude' })
  const shell = shells[1]
  shell.process = 'claude'
  shell.output('❯ ')
  const agent = { ...pane, provider: 'claude', conversationId: 'stop-claude', source: 'startup' }
  await request('agent.bind', agent)
  await request('agent.signal', { ...agent, signal: 'submit', quickText: '실행' })
  const read = () => request('chat.read', { ...pane, main: false })
  const { conversation, stopVersion } = await read()
  await request('chat.stop', { ...pane, main: false, conversation, stopVersion })
  assert.deepEqual(shell.writes, ['\x03'])
  assert.deepEqual(shells[0].writes, [])
  shell.output('\x1b[2J\x1b[H■ Interrupted · What should Claude do instead?')
  assert.notEqual((await read()).state, 'ready')
  shell.output('\r\n❯ ')
  assert.equal((await read()).state, 'ready')
  await request('chat.send', { ...pane, main: false, conversation, text: '다음 질문', sendId: 'next' })
  assert.deepEqual(shell.writes, ['\x03', '\x1b[200~다음 질문\x1b[201~\r'])
})

test('a running API turn blocks stale ready cues and an id-less Stop keeps the matching saved answer', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const api = require('../dist/runtime/server/chat-history')
  const turn = { id: 'a', status: 'inProgress', items: [] }
  t.mock.method(api, 'readHistory', async () => api.projectTurns([turn]))
  const agent = { ...pane, provider: 'codex', conversationId: 'ordinary' }
  const show = () => request('chat.read', { ...pane, main: true })
  shells[0].process = 'codex'
  shells[0].output('› ')
  await request('agent.bind', { ...agent, source: 'startup' })
  const { conversation, state } = await show()
  assert.equal(state, 'running')
  await assert.rejects(request('chat.stop', { ...pane, main: true, conversation, stopVersion: 0 }))
  await assert.rejects(request('chat.send', { ...pane, main: true, conversation, text: 'blocked' }))
  Object.assign(turn, { id: 'b', status: 'completed', items: [
    { id: 'q', type: 'userMessage', content: [{ type: 'text', text: 'submitted' }] },
    { id: 'a', type: 'agentMessage', phase: 'final_answer', text: 'saved before Stop' }
  ] })
  await request('agent.signal', { ...agent, signal: 'stop' })
  assert.equal((await show()).complete.turnId, 'b')
  assert.deepEqual(shells[0].writes, [])
})

test('a lone replacement on the root cannot claim a plan with no verified author or delivery', async t => {
  const { taskId, api, ui, plan, shells } = await workspace(t)
  await request('plan.confirm', { taskId, revision: plan.revision })
  for (const { id, revision } of [api, ui]) {
    await request('task.update', { taskId: id, revision, patch: { status: 'completed' } })
  }
  const pane = await request('tab.create', { taskId })
  const agent = { provider: 'codex', conversationId: 'replacement' }
  shells[0].process = 'codex'
  await request('agent.bind', { ...pane, ...agent, source: 'startup' })
  await assert.rejects(request('work.add', {
    taskId, link: { ...pane, agent }, sessionId: pane.sessionId,
    kind: 'outcome', planId: plan.id, planRevision: plan.history.at(-1).revision, summary: 'other'
  }), /verified Main/)
})

test('a terminal prompt cannot confirm a different chat send, even on the same thread', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const agent = { ...pane, provider: 'codex', conversationId: 'mismatch' }
  t.mock.method(require('../dist/runtime/server/chat-history'), 'readHistory', async () => ({ messages: [] }))
  shells[0].process = 'codex'
  shells[0].output('› ')
  await request('agent.bind', { ...agent, source: 'startup' })
  const show = () => request('chat.read', { ...pane, main: true })
  const { conversation } = await show()
  await request('chat.send', { ...pane, main: true, conversation, sendId: 'pending', text: '채팅 초안' })
  await request('session.write', { sessionId: pane.sessionId, data: '터미널\r' })
  const snapshot = await show()
  assert.equal(snapshot.submitted, undefined)
  assert.equal(snapshot.unconfirmed, 'pending')
  assert.equal(snapshot.pending, false)
})

test('ordinary foreground Codex takes a single first chat before SessionStart and confirms by saved turn', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const shell = shells[0]
  shell.process = 'codex'
  shell.output('› 1. Review hooks\r\n2. Trust all and continue\r\nenter confirm · esc skip\x1b]7501;state=blocked:app=codex:kind=permission\x1b\\')
  assert.equal((await request('chat.read', { ...pane, main: true })).state, 'waiting')
  await request('session.write', { sessionId: pane.sessionId, data: '\r' })
  shell.output('\x1b]7501;state=idle:app=codex\x1b\\\x1b[2J\x1b[H› ')
  shell.writes.length = 0
  const api = require('../dist/runtime/server/chat-history')
  const turns = []
  t.mock.method(api, 'readHistory', async () => api.projectTurns(turns))
  const agent = { ...pane, provider: 'codex', conversationId: 'new', source: 'startup' }
  const read = () => request('chat.read', { ...pane, main: true })
  const { conversation, state } = await read()
  assert.ok(conversation)
  assert.equal(state, 'ready')
  await assert.rejects(request('quick.show', pane))
  const send = sendId => request('chat.send', { ...pane, main: true, conversation, sendId, text: '한글' })
  await send('first')
  await assert.rejects(send('double'))
  shell.output('\x1b[2J\x1b[H› 1. Review hooks\r\n2. Trust all and continue\r\nenter confirm · esc skip\x1b]7501;state=blocked:app=codex:kind=permission:id=startup/hooks\x1b\\')
  assert.equal((await read()).state, 'waiting')
  await request('session.write', { sessionId: pane.sessionId, data: '\r' })
  shell.output('\x1b[2J\x1b[H› ')
  await request('agent.bind', agent)
  assert.equal((await read()).conversation, conversation)
  assert.equal((await read()).pending, true)
  for (const turnId of ['first', 'second']) {
    if (turnId === 'second') {
      await send(turnId)
      await request('agent.signal', { ...agent, signal: 'stop', turnId: 'first' })
      assert.equal((await read()).pending, true)
      assert.notEqual((await read()).submitted, turnId)
    }
    turns.unshift({ id: turnId, status: 'completed', items: [
      { type: 'userMessage', id: 'q', content: [{ type: 'text', text: '한글' }] },
      { type: 'agentMessage', id: 'a', phase: 'final_answer', text: '완료' },
    ] })
    await request('agent.signal', { ...agent, signal: 'stop', turnId })
    await request('agent.signal', { ...agent, signal: 'stop', turnId: 'first' })
    const result = await read()
    assert.equal(result.submitted, turnId)
    assert.equal(result.complete.turnId, turnId)
    assert.equal(result.messages.length, turns.length * 2)
  }
  shell.process = 'zsh'
  await assert.rejects(send('shell'))
  shell.process = 'codex'
  shell.output('› ')
  assert.notEqual((await read()).conversation, conversation)
  await assert.rejects(send('stale'))
  assert.deepEqual(shell.writes, ['\x1b[200~한글\x1b[201~\r', '\r', '\x1b[200~한글\x1b[201~\r'])
})

test('Codex skill can track a verified active direct turn without a submit hook, once only', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const api = require('../dist/runtime/server/chat-history')
  const turn = { id: 'current', status: 'interrupted', completedAt: null, startedAt: Math.floor(Date.now()/1000),
    items: [{ id: 'q', type: 'userMessage', content: [{ type: 'text', text: '수정해' }] }] }
  t.mock.method(api, 'readHistory', async () => api.projectTurns([turn]))
  shells[0].process = 'codex'
  const start = source => hook(pane, 'codex', 'first', source)
  const first = await start('startup')
  assert.match(first.hookSpecificOutput.additionalContext, /munni request list --json/)
  assert.match(first.hookSpecificOutput.additionalContext, /munni context turn/)
  assert.equal(await start('resume'), undefined)
  const list = () => request('requests.list', { link: pane })
  const create = revision => request('requests.start', { link: pane, revision, kind: 'change', title: '수정', newGroup: '앱' })
  assert.equal((await request('requests.show', { tabId: pane.tabId })).enabled, true)
  await assert.rejects(list())
  shells[0].output('\x1b]7501;state=working:app=codex\x1b\\')
  assert.equal(await request('agent.signal', { ...pane, provider: 'codex', conversationId: 'first', signal: 'submit' }), undefined)
  await assert.rejects(create(0))
  const { revision } = await list()
  turn.id = 'internal'
  turn.items[0].content[0].text = '<munni>internal'
  await assert.rejects(list())
  await assert.rejects(create(revision))
  turn.items[0].content[0].text = '수정해'
  await assert.rejects(create(revision))
  await list()
  const { id } = await create(revision)
  await assert.rejects(list())
  assert.equal(await start('startup'), undefined)
  assert.ok((await start('compact')).hookSpecificOutput.additionalContext.includes('munni request list --json'))
  await request('requests.update', { link: pane, id, status: 'completed', summary: '수정함',
    reason: '설정 누락', verification: '재시작 후 확인' })
  await request('agent.signal', { ...pane, provider: 'codex', conversationId: 'first', signal: 'stop', turnId: turn.id })
  await assert.rejects(list())
  const board = await request('requests.show', { tabId: pane.tabId })
  assert.equal(board.items[0].turns[0].status, 'completed')
  assert.equal(board.items[0].turns[0].reason, '설정 누락')
  assert.equal(board.items[0].turns[0].verification, '재시작 후 확인')
})

test('first chat times out without losing the editor or writing the prompt twice', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  shells[0].process = 'codex'
  shells[0].output('› ')
  const read = () => request('chat.read', { ...pane, main: true })
  const { conversation } = await read()
  const send = () => request('chat.send', { ...pane, main: true, conversation, sendId: 'pending', text: '첫 메시지' })
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  await send()
  t.mock.timers.tick(15001)
  const result = await read()
  assert.equal(result.pending, false)
  assert.equal(result.unconfirmed, 'pending')
  assert.equal(result.conversation, conversation)
  await assert.rejects(send())
  const api = require('../dist/runtime/server/chat-history')
  t.mock.method(api, 'readHistory', async () => api.projectTurns([{
    id: 'late', status: 'interrupted', completedAt: null,
    items: [{ id: 'u', type: 'userMessage', content: [{ type: 'text', text: '첫 메시지' }] }],
  }]))
  await request('agent.bind', { ...pane, provider: 'codex', conversationId: 'delayed', source: 'startup' })
  const received = await read()
  assert.equal(received.unconfirmed, undefined)
  assert.equal(received.submitted, 'pending')
  assert.deepEqual(received.messages.map(m => m.text), ['첫 메시지'])
  assert.equal(shells[0].writes.length, 1)
})

test('Codex board reads cannot authorize a different task or a completed API turn', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const agent = { ...pane, provider: 'codex', conversationId: 'thread' }
  shells[0].process = 'codex'
  const api = require('../dist/runtime/server/chat-history')
  const turn = { id: 'one', status: 'inProgress', startedAt: Math.floor(Date.now()/1000),
    items: [{ type: 'userMessage', id: 'q', content: [{ type: 'text', text: '수정해' }] }] }
  t.mock.method(api, 'readHistory', async () => api.projectTurns([turn]))
  await request('agent.bind', { ...agent, source: 'startup' })
  await request('requests.change', { tabId: pane.tabId, revision: 0, action: 'record', enabled: true })
  shells[0].output('\x1b]7501;state=working:app=codex\x1b\\')
  const list = () => request('requests.list', { link: pane })
  const { revision } = await list()
  const start = () => request('requests.start', { link: pane, revision, title: '화면', kind: 'change', newGroup: '테스트' })
  await request('task.create', { title: '다른 작업', projectId: dir, link: pane })
  await assert.rejects(start(), /list again/)
  await list()
  turn.status = 'completed'
  await assert.rejects(start())
  turn.status = 'interrupted'
  turn.completedAt = turn.startedAt
  await assert.rejects(start())
  assert.deepEqual((await request('requests.show', { tabId: pane.tabId })).items, [])
})

test('a bound Claude exchange remains visible only to its conversation, even without an identity environment variable', async t => {
  const { dir, shells, last } = fixture(t)
  const { id: taskId } = await request('task.create', { title: 'Scoped', projectId: dir })
  const pane = await request('tab.create', { taskId })
  shells[0].process = 'claude'
  await hook(pane, 'claude', 'original', 'startup')
  const current = async () => (await request('layout.snapshot', {})).sessions[0]
  await contextCommand('turn', [taskId, '--question', 'First?', '--answer', 'First answer', '--json'])
  const first = last()
  assert.match(first.conversationRef, /^[a-f0-9]{64}$/)
  assert.equal(first.workspaceId, pane.tabId)
  assert.equal((await current()).conversationRef, first.conversationRef)
  await hook(pane, 'claude', 'another', 'startup')
  await contextCommand('turn', [taskId, '--question', 'Second?', '--answer', 'Second answer', '--json'])
  assert.notEqual((await current()).conversationRef, first.conversationRef)
  assert.equal((await current()).conversationRef, last().conversationRef)
  const work = await request('work.show', { taskId, scope: { workspaceId: pane.tabId, conversationRef: first.conversationRef } })
  assert.deepEqual(work.events.map(e => e.summary), ['First answer'])
})

test('the verified Main can resolve a worker question but cannot author that worker’s exchange', async t => {
  const { taskId, api, shells, show } = await workspace(t)
  const main = await request('tab.create', { taskId })
  const worker = await request('tab.create', { taskId: api.id })
  shells[0].process = shells[1].process = 'codex'
  await hook(worker, 'codex', 'worker', 'startup')
  const question = await request('work.add', { taskId: api.id, kind: 'question', summary: 'Proceed?',
    link: worker, sessionId: worker.sessionId })
  await hook(main, 'codex', 'main', 'startup')
  process.env.CODEX_THREAD_ID = 'main'
  await assert.rejects(contextCommand('turn', [api.id, '--question', 'Question?', '--answer', 'Answer']))
  await contextCommand('resolve', [api.id, String(question.seq), '--summary', 'Yes'])
  assert.equal((await show()).open.length, 0)
  const state = (await request('layout.snapshot', {})).sessions.find(s => s.id === worker.sessionId)
  assert.notEqual(state.agentState, 'waiting')
})

test('assigning a Task before SessionStart keeps a new Codex composer available', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  shells[0].process = 'codex'
  shells[0].output('› ')
  const read = () => request('chat.read', { ...pane, main: true })
  const { conversation } = await read()
  assert.ok(conversation)
  await request('task.create', { title: 'Assigned', projectId: dir, link: pane })
  assert.equal((await read()).conversation, conversation)
  await request('chat.send', { ...pane, main: true, conversation, sendId: 'first', text: '첫 요청' })
  assert.equal(shells[0].writes.length, 1)
})

test('an open question from a previous conversation cannot keep a reused terminal waiting', async t => {
  const { dir, shells } = fixture(t)
  const { id: taskId } = await request('task.create', { title: 'Questions', projectId: dir })
  const pane = await request('tab.create', { taskId })
  shells[0].process = 'claude'
  const current = async () => (await request('layout.snapshot', {})).sessions[0]
  const ask = async id => {
    await hook(pane, 'claude', id, 'startup')
    const question = await request('work.add', { taskId, link: pane, sessionId: pane.sessionId,
      kind: 'question', summary: id })
    assert.equal((await current()).agentState, 'waiting')
    return question.seq
  }
  const previous = await ask('previous')
  const resolves = await ask('active')
  await request('work.add', { taskId, kind: 'resolution', resolves, summary: 'OK' })
  assert.notEqual((await current()).agentState, 'waiting')
  assert.deepEqual((await request('work.show', { taskId })).open.map(q => q.seq), [previous])
})

test('a delayed Stop from a restored turn cannot replace the new pending submission', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  shells[0].process = 'codex'
  shells[0].output('› ')
  const api = require('../dist/runtime/server/chat-history')
  const turn = id => ({ id, status: 'completed', items: [
    { type: 'userMessage', id: 'q', content: [{ type: 'text', text: '동일한 요청' }] },
    { type: 'agentMessage', id: 'a', phase: 'final_answer', text: '답변' }
  ] })
  const turns = [turn('old')]
  t.mock.method(api, 'readHistory', async () => api.projectTurns(turns))
  const agent = { ...pane, provider: 'codex', conversationId: 'resumed' }
  const read = () => request('chat.read', { ...pane, main: true })
  await request('agent.bind', { ...agent, source: 'resume' })
  const { conversation, complete } = await read()
  assert.equal(complete.turnId, 'old')
  await request('chat.send', { ...pane, main: true, conversation, sendId: 'new', text: '동일한 요청' })
  await request('agent.signal', { ...agent, signal: 'stop', turnId: 'old' })
  turns.unshift(turn('new'))
  await delay(350)
  const refreshed = await read()
  assert.equal(refreshed.submitted, 'new')
  assert.equal(refreshed.messages.length, 4)
})

test('reopening a detached agent without a Task restores its recording opt-out and sibling terminals', async t => {
  const { dir, shells } = fixture(t)
  const main = await request('tab.create', { cwd: dir })
  const peer = await request('tab.addPage', { tabId: main.tabId, name: 'peer' })
  shells[1].process = 'claude'
  await hook(peer, 'claude', 'detached-agent', 'startup')
  await request('requests.change', { tabId: main.tabId, revision: 0, action: 'record', enabled: false })
  await request('tab.close', { tabId: main.tabId })
  const other = await request('tab.create', { cwd: dir })
  const opened = await request('layout.openSession', { sessionId: peer.sessionId, tabId: other.tabId })
  assert.equal(opened.tabId, main.tabId)
  assert.equal((await request('pane.current', main)).tabId, main.tabId)
  assert.equal((await request('requests.show', { tabId: opened.tabId })).enabled, false)
  assert.equal((await request('requests.show', { tabId: other.tabId })).enabled, true)
  assert.equal(shells.length, 3)
})

test('an empty Enter in the ready terminal does not consume first chat input', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  shells[0].process = 'codex'
  shells[0].output('› ')
  const read = () => request('chat.read', { ...pane, main: true })
  const { conversation } = await read()
  assert.ok(conversation)
  await request('session.write', { sessionId: pane.sessionId, data: '\r' })
  assert.equal((await read()).conversation, conversation)
  await request('session.write', { sessionId: pane.sessionId, data: '터미널 입력' })
  await request('session.write', { sessionId: pane.sessionId, data: '\r' })
  assert.equal((await read()).conversation, '')
})

test('a previously missing turn that predates a chat send cannot confirm it', async t => {
  const { dir, shells } = fixture(t)
  const pane = await request('tab.create', { cwd: dir })
  shells[0].process = 'codex'
  shells[0].output('› ')
  const api = require('../dist/runtime/server/chat-history')
  const turns = []
  t.mock.method(api, 'readHistory', async () => api.projectTurns(turns))
  const agent = { ...pane, provider: 'codex', conversationId: 'late-history' }
  const read = () => request('chat.read', { ...pane, main: true })
  await request('agent.bind', { ...agent, source: 'resume' })
  const { conversation } = await read()
  const turn = (id, startedAt) => ({ id, startedAt, status: 'completed', items: [
    { type: 'userMessage', id: 'q', content: [{ type: 'text', text: 'same' }] },
    { type: 'agentMessage', id: 'a', phase: 'final_answer', text: 'answer' }
  ] })
  turns.push(turn('old', Math.floor(Date.now() / 1000) - 60))
  await request('chat.send', { ...pane, main: true, conversation, sendId: 'new', text: 'same' })
  const pending = await read()
  assert.equal(pending.submitted, undefined)
  assert.equal(pending.pending, true)
  turns.unshift(turn('current', Math.floor(Date.now() / 1000)))
  await request('agent.signal', { ...agent, signal: 'stop', turnId: 'current' })
  assert.equal((await read()).submitted, 'new')
})

// Keep the actual terminal server, App Server sockets, launch reservations,
// AgentLinks and stores. Control only the provider's responses and timing.
async function managedFixture(t) {
  const { randomUUID } = require('node:crypto')
  const { CodexLive } = require('../dist/runtime/runtime/codex-live')
  const { CodexAppError } = require('../dist/runtime/runtime/codex-app')
  const { dir, service, shells, last } = fixture(t)
  const original = process.env.MUNNI_CODEX_MANAGED
  process.env.MUNNI_CODEX_MANAGED = '1'
  const sockets = []
  const events = []
  const desktop = new ServerClient(() => {}, event => events.push(event))
  t.after(async () => {
    if (original === undefined) delete process.env.MUNNI_CODEX_MANAGED
    else process.env.MUNNI_CODEX_MANAGED = original
    desktop.dispose()
    for (const socket of sockets) socket.destroy()
    await service.codex.stop()
  })
  await desktop.connect(true)
  const spawn = require('node:child_process').spawn
  const markers = new Map()
  const executable = join(__dirname, 'helpers/codex-app-server.cjs')
  t.mock.method(require('node:child_process'), 'spawn', (file, args, options) => {
    if (file !== executable) return spawn(file, args, options)
    markers.set(args[2], options.env.MUNNI_CODEX_GROUP)
    return spawn(file, args, options)
  })
  t.mock.method(runtime, 'reserveCodexSocket', () => join(mkdtempSync('/tmp/mjb-'), 'rpc'))
  const threads = new Map()
  const calls = []
  const handlers = new Map()
  t.mock.method(CodexLive.prototype, 'request', async function (method, params) {
    calls.push({ method, params })
    if (method === 'thread/start' || method === 'thread/resume') {
      const id = params.threadId ?? randomUUID()
      threads.set(id, this)
      return { thread: { id } }
    }
    if (method === 'thread/turns/list') return { data: [] }
    if (method === 'turn/steer') return { turnId: params.expectedTurnId }
    if (method === 'turn/start') {
      const handle = handlers.get(params.threadId)
      if (handle) return handle(params)
      throw new CodexAppError({ stage: 'live', reason: 'rpc' })
    }
    return {}
  })
  async function launch(pane, purpose = 'direct') {
    const { sessionId, paneId, model, effort } = pane
    const shell = shells.find(s => s.options.env.MUNNI_SESSION_ID === sessionId)
    const socket = await runtime.connectSocket()
    sockets.push(socket)
    const params = { sessionId, paneId, model, effort, executable, purpose, mode: 'start',
      roots: [], cwd: shell.options.cwd, path: process.env.PATH, capability: shell.options.env.MUNNI_CODEX_LAUNCH }
    const { threadId, remote } = await new Promise((resolve, reject) => {
      readMessages(socket, reply => {
        if (reply.id === 1) reply.ok ? resolve(reply.result) : reject(new Error(reply.error))
      })
      sendMessage(socket, { id: 1, method: 'codex.launch', params })
    })
    shell.output('\x1b[2J\x1b[H› Type a message')
    const agent = { provider: 'codex', conversationId: threadId }
    const source = { ...pane, agent, groupId: markers.get(remote) }
    const event = (method, fields, id) => threads.get(threadId).onEvent({ method, id, params: { threadId, ...fields } })
    const turn = (status, id = 'shared') => event(status === 'inProgress' ? 'turn/started' : 'turn/completed',
      { turn: { id, status, items: [] } })
    const close = async () => {
      socket.destroy()
      for (let i = 0; i < 100 && service.codex.session(sessionId); i++) await delay(2)
      assert.equal(service.codex.session(sessionId), undefined)
    }
    return { ...pane, agent, source, threadId, remote, shell, turn, event, close }
  }
  async function connect(pane, purpose) {
    const member = await launch(pane, purpose)
    handlers.set(member.threadId, () => ({ turn: { id: randomUUID() } }))
    if (!purpose) {
      process.env.MUNNI_SESSION_ID = member.sessionId
      process.env.MUNNI_CODEX_GROUP = member.source.groupId
      process.env.CODEX_THREAD_ID = member.threadId
    }
    return member
  }
  const texts = member => calls.filter(c => c.method === 'turn/start' &&
    c.params.threadId === member.threadId).map(c => c.params.input[0].text)
  return { dir, last, connect, texts, launch, events, calls, desktop, handlers, shells }
}

test('managed chat sends only its own text and clears the matching terminal draft after acceptance', async t => {
  const { launch, desktop, handlers, texts, dir } = await managedFixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const main = await launch(pane)
  const { sessionId, shell, threadId } = main
  const target = { ...pane, main: true }
  const read = () => desktop.request('chat.read', target)
  const type = data => desktop.request('session.write', { sessionId, data })
  main.turn('inProgress', 'prior')
  main.turn('completed', 'prior')
  await desktop.request('session.attach', { sessionId })
  shell.output('\x1b[2J\x1b[H› 첫 줄\r\n  둘째 줄')
  await type('\x1b[200~첫 줄\n둘째 줄\x1b[201~')
  const { conversation, state } = await read()
  assert.equal(state, 'done')
  const send = text => desktop.request('chat.send', { ...target, conversation, text })
  const before = shell.writes.length
  await assert.rejects(send('rejected'), /거절/)
  assert.equal(shell.writes.length, before, 'rejected RPC keeps the draft')
  handlers.set(threadId, () => ({ turn: { id: 'next', status: 'inProgress', items: [] } }))
  await send('채팅만 전송')
  assert.deepEqual(texts(main), ['rejected', '채팅만 전송'])
  assert.equal(shell.writes.length, before + 1)
  assert.equal(shell.writes.at(-1), '\x15\x0b'.repeat(3))
  assert.equal((await read()).pending, true)
})

test('a delayed chat receipt leaves newer terminal input intact', async t => {
  const { launch, desktop, handlers, dir } = await managedFixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const main = await launch(pane)
  const { sessionId, shell } = main
  const target = { ...pane, main: true }
  main.turn('inProgress', 'prior')
  main.turn('completed', 'prior')
  await desktop.request('session.attach', { sessionId })
  const type = data => desktop.request('session.write', { sessionId, data })
  await type('original')
  const { conversation } = await desktop.request('chat.read', target)
  const started = Promise.withResolvers(), finish = Promise.withResolvers()
  handlers.set(main.threadId, () => { started.resolve(); return finish.promise })
  const sent = desktop.request('chat.send', { ...target, conversation, text: 'request' })
  await started.promise
  await type(' subsequent edit')
  finish.resolve({ turn: { id: 'after', status: 'inProgress', items: [] } })
  await sent
  assert.deepEqual(shell.writes, ['original', ' subsequent edit'])
})

test('a terminal submission clears the prior chat draft only on a fresh user item', async t => {
  const { Chat } = require('../dist/runtime/main/chat')
  const { launch, desktop, dir } = await managedFixture(t)
  const pane = await request('tab.create', { cwd: dir })
  const main = await launch(pane)
  const { sessionId } = pane
  const chat = new Chat(desktop, () => ({}), () => true, () => {}, () => {})
  t.after(() => chat.dispose())
  const view = { ...pane, mode: 'chat' }
  chat.view('main', view)
  const read = () => chat.read('main', view)
  const edit = async text => {
    const c = await read()
    chat.edit('main', { ...view, conversation: c.conversation, lease: c.lease,
      editor: { ...c.editor, text, start: text.length, end: text.length } })
  }
  const type = data => desktop.request('session.write', { sessionId, data })
  const prompt = (id, text) => main.event('item/completed', {
    turnId: 'now', item: { id, type: 'userMessage', content: [{ type: 'text', text }] },
  })
  await desktop.request('session.attach', { sessionId })
  main.shell.output('\x1b[2J\x1b[H› ')
  await edit('채팅 초안')
  await type('terminal')
  assert.equal((await read()).editor.text, '채팅 초안')
  await type('\r')
  main.turn('inProgress', 'now')
  prompt('internal', '<send_user_message_question_reply>private')
  assert.equal((await read()).editor.text, '채팅 초안')
  prompt('first', 'terminal')
  assert.equal((await read()).editor.text, '')
  await edit('다음 초안')
  prompt('first', 'terminal')
  assert.equal((await read()).editor.text, '다음 초안')
  await type('later\r')
  await delay(5)
  await edit('이미 새로 작성 중')
  prompt('second', 'later')
  assert.equal((await read()).editor.text, '이미 새로 작성 중')
  await type('follow-up')
  await type('\t')
  assert.equal((await read()).editor.text, '이미 새로 작성 중')
  prompt('queued', 'follow-up')
  assert.equal((await read()).editor.text, '')
})

async function boundary(t) {
  const fixture = await managedFixture(t)
  const { dir, launch } = fixture
  async function plan(title, beside) {
    const { id: taskId } = await request('task.create', { title, projectId: dir })
    const pane = beside
      ? await request('pane.split', { target: { paneId: beside.paneId }, direction: 'right', taskId, cwd: dir })
      : await request('tab.create', { taskId, cwd: dir })
    const main = await launch(pane)
    const link = { ...pane, agent: main.agent }
    const input = { goal: title, approach: 'verify', tests: [], phases: [
      { id: 'phase-one', title: 'worker', summary: 'verify', dependsOn: [], commitIds: ['one'],
        execution: { model: 'gpt-6.3-astra', effort: 'high', reason: 'check' } },
    ], prs: [{ id: 'work', title, purpose: 'verify', scope: 'assigned', commits: [
      { id: 'one', message: 'test', purpose: 'check', changes: ['verify'], plannedFiles: ['a.ts'] },
    ] }] }
    const draft = await request('plan.update', { taskId, link, plan: input })
    const saved = await request('plan.confirmAssigned', { taskId, revision: draft.revision })
    const target = { taskId, revision: saved.revision, planId: saved.id, sessionId: pane.sessionId }
    const assignment = { taskId, revision: saved.revision, workerId: saved.phases[0].taskId, link }
    const worker = await launch(await request('plan.launch', assignment), 'worker')
    assert.equal(worker.remote, main.remote)
    const receipt = async () => (await request('work.show', { taskId })).nodes.find(n => n.id === taskId).implementation
    const dispatch = () => request('plan.dispatch', { ...assignment, sessionId: worker.sessionId })
    return { main, worker, pane, target, receipt, dispatch }
  }
  const a = await plan('A')
  const b = await plan('B', a.pane)
  assert.equal(a.worker.tabId, b.worker.tabId)
  assert.notEqual(a.main.remote, b.main.remote)
  return { a, b, ...fixture }
}

test('reviewed close binds the caller, ignores later tabs, and never grants general control', async t => {
  const { a, b, dir } = await boundary(t)
  // These are fixture-only PTYs with synthetic PIDs.
  t.mock.method(SessionManager.prototype, 'terminate', ({ pty }) => { setImmediate(() => pty.exit({ signal: 9 })) })
  const source = a.main.source
  const inspect = () => cliRequest('session.inspect', { source })
  const close = (review, ...sessionIds) => cliRequest('session.close', { source, review, sessionIds })
  const split = await request('pane.split', { target: { paneId: a.pane.paneId }, direction: 'down', cwd: dir })
  const elsewhere = await request('tab.create', { cwd: dir })
  await assert.rejects(cliRequest('session.inspect', { source: { ...source, groupId: 'wrong' } }))
  await assert.rejects(cliRequest('session.inspect', { source: { ...source, agent: b.main.agent } }))
  b.worker.turn('inProgress')
  b.worker.event('item/commandExecution/requestApproval', { turnId: 'shared', itemId: 'c', command: 'pwd' }, 7)
  const list = await inspect()
  assert.equal(list.caller, source.sessionId)
  assert.deepEqual(list.candidates.map(s => s.sessionId).sort(),
    [a.worker.sessionId, b.main.sessionId, b.worker.sessionId, split.sessionId].sort())
  assert.ok(list.candidates.find(s => s.sessionId === split.sessionId).split)
  assert.equal(list.candidates.find(s => s.sessionId === split.sessionId).role, 'terminal')
  assert.match(list.candidates.find(s => s.sessionId === b.worker.sessionId).warnings.join(), /승인/)
  assert.match(list.candidates.find(s => s.sessionId === b.main.sessionId).warnings.join(), /작업자/)
  for (const invalid of [source.sessionId, elsewhere.sessionId, split.sessionId, '1']) {
    await assert.rejects(close((await inspect()).review, split.sessionId, invalid), /Selection/)
  }
  const review = (await inspect()).review
  const late = await request('tab.addPage', { tabId: a.pane.tabId, cwd: dir })
  const control = { source, fromSessionId: source.sessionId, sessionId: b.worker.sessionId }
  for (const method of ['session.write', 'session.read', 'session.kill'])
    await assert.rejects(cliRequest(method, { ...control, data: 'x' }), /assigned workers/)
  const result = await close(review, split.sessionId, b.worker.sessionId, b.main.sessionId)
  assert.deepEqual(result.closed, [split.sessionId, b.worker.sessionId, b.main.sessionId])
  assert.deepEqual(result.retained.sort(), [a.main.sessionId, a.worker.sessionId, late.sessionId].sort())
  assert.ok((await request('session.list')).some(s => s.id === elsewhere.sessionId))
  assert.equal((await request('plan.show', { taskId: b.target.taskId })).id, b.target.planId)
  await assert.rejects(close(review, a.worker.sessionId), /expired/)
})

test('reviewed close rechecks foreground jobs, shell prompts and drafts without exposing text', async t => {
  const { dir, shells } = fixture(t)
  t.mock.method(SessionManager.prototype, 'terminate', ({ pty }) => { setImmediate(() => pty.exit({ signal: 9 })) })
  const pane = await request('tab.create', { cwd: dir })
  const { sessionId } = await request('tab.addPage', { tabId: pane.tabId, cwd: dir })
  const agent = { provider: 'codex', conversationId: 'reviewer' }
  shells[0].process = 'codex'
  await request('agent.bind', { ...pane, ...agent, source: 'startup' })
  const source = { ...pane, agent }
  const inspect = () => cliRequest('session.inspect', { source })
  const close = ({ review }) => cliRequest('session.close', { source, review, sessionIds: [sessionId] })
  const shell = shells[1]
  shell.process = shell.options.env.SHELL
  const idle = await inspect()
  shell.process = 'sleep'
  await assert.rejects(close(idle), /changed/)
  const busy = await inspect()
  assert.ok(busy.candidates[0].warnings.includes('작업 중'))
  shell.process = shell.options.env.SHELL
  shell.output('\x1b]133;C\x07private output [y/n]')
  const waiting = await inspect()
  assert.match(waiting.candidates[0].warnings.join(), /입력 대기/)
  assert.doesNotMatch(JSON.stringify(waiting), /private output/)
  shell.output('\x1b]133;D\x07')
  const ready = await inspect()
  await request('session.write', { sessionId, data: 'private draft' })
  await assert.rejects(close(ready), /changed/)
  const typing = await inspect()
  assert.match(typing.candidates[0].warnings.join(), /입력 중/)
  assert.doesNotMatch(JSON.stringify(typing), /private draft/)
})

test('reviewed close rejects a replacement turn, unfinished composition and agent draft', async t => {
  const { a, desktop } = await boundary(t)
  t.mock.method(SessionManager.prototype, 'terminate', ({ pty }) => { setImmediate(() => pty.exit({ signal: 9 })) })
  const source = a.main.source
  const { sessionId } = a.worker
  const inspect = () => cliRequest('session.inspect', { source })
  const close = ({ review }) => cliRequest('session.close', { source, review, sessionIds: [sessionId] })
  a.worker.turn('inProgress')
  const first = await inspect()
  a.worker.turn('completed')
  a.worker.turn('inProgress', 'next')
  await assert.rejects(close(first), /changed/)
  a.worker.turn('completed', 'next')
  await desktop.request('session.attach', { sessionId })
  const idle = await inspect()
  await desktop.request('session.composition', { sessionId, active: true })
  await assert.rejects(close(idle), /changed/)
  const composing = await inspect()
  assert.match(composing.candidates.find(s => s.sessionId === sessionId).warnings.join(), /입력 중/)
  await desktop.request('session.composition', { sessionId, active: false })
  const ready = await inspect()
  await desktop.request('session.write', { sessionId, data: 'unsubmitted draft' })
  await assert.rejects(close(ready), /changed/)
  const draft = await inspect()
  assert.doesNotMatch(JSON.stringify(draft), /unsubmitted draft/)
  await desktop.request('session.write', { sessionId, data: ' continued' })
  await assert.rejects(close(draft), /changed/)
})

test('reviewed close limits requests to their terminal and notices a replacement approval', async t => {
  const { dir, shells } = fixture(t)
  t.mock.method(SessionManager.prototype, 'terminate', ({ pty }) => { setImmediate(() => pty.exit({ signal: 9 })) })
  const { id: taskId } = await request('task.create', { title: 'Shared', projectId: dir })
  const pane = await request('tab.create', { cwd: dir })
  const target = await request('pane.split', { target: { paneId: pane.paneId }, direction: 'right', taskId, cwd: dir })
  const other = await request('tab.create', { taskId, cwd: dir })
  const agent = { provider: 'codex', conversationId: 'reviewer' }
  shells[0].process = 'codex'
  await request('agent.bind', { ...pane, ...agent, source: 'startup' })
  const source = { ...pane, agent }
  const inspect = () => cliRequest('session.inspect', { source })
  const approval = { taskId, kind: 'approval', summary: 'Ready?' }
  await request('work.add', { ...approval, sessionId: other.sessionId })
  assert.doesNotMatch((await inspect()).candidates[0].warnings.join(), /승인/)
  const first = await request('work.add', { ...approval, sessionId: target.sessionId })
  const { candidates, review } = await inspect()
  assert.match(candidates[0].warnings.join(), /승인 요청 미해결/)
  await request('work.add', { taskId, kind: 'resolution', resolves: first.seq, summary: 'Yes' })
  await request('work.add', { ...approval, sessionId: target.sessionId })
  await assert.rejects(cliRequest('session.close', { source, review, sessionIds: [target.sessionId] }), /changed/)
})

test('reviewed close invalidates an approval list even if its first prompt is unchanged', async t => {
  const { a } = await boundary(t)
  t.mock.method(SessionManager.prototype, 'terminate', () => {})
  a.worker.turn('inProgress')
  const ask = id => a.worker.event('item/commandExecution/requestApproval',
    { turnId: 'shared', itemId: 'cmd-' + id, command: 'pwd' }, id)
  const source = a.main.source
  ask(1)
  const { review } = await cliRequest('session.inspect', { source })
  ask(2)
  await assert.rejects(cliRequest('session.close', { source, review, sessionIds: [a.worker.sessionId] }), /changed/)
  assert.equal((await request('session.list')).length, 4)
})

test('reviewed close cancels the entire selection when a selected terminal changes', async t => {
  const { a, b } = await boundary(t)
  const source = a.main.source
  const { review } = await cliRequest('session.inspect', { source })
  await request('session.rename', { sessionId: b.main.sessionId, name: 'changed' })
  await assert.rejects(cliRequest('session.close', {
    source, review, sessionIds: [a.worker.sessionId, b.main.sessionId],
  }), /changed/)
  assert.equal((await request('session.list')).length, 4)
})

test('reviewed close removes a completed main but keeps its plan, results and activity on restart', async t => {
  const { dir, shells, restart } = fixture(t)
  t.mock.method(SessionManager.prototype, 'terminate', ({ pty }) => { setImmediate(() => pty.exit({ signal: 9 })) })
  const { id: taskId, revision } = await request('task.create', { title: 'Done', projectId: dir })
  const pane = await request('tab.create', { cwd: dir })
  const main = await request('pane.split', { target: { paneId: pane.paneId }, taskId, direction: 'down', cwd: dir })
  const agent = { provider: 'codex', conversationId: 'reviewer' }
  shells[0].process = 'codex'
  await request('agent.bind', { ...pane, ...agent, source: 'startup' })
  const source = { ...pane, agent }
  const draft = await request('plan.update', { taskId, plan: {
    goal: 'Review', approach: 'Keep results', phases: [], prs: [],
    tests: [{ id: 'test', name: 'Unit', level: 'unit', type: 'unit', given: 'a', when: 'b', then: 'c', purpose: 'test' }],
  } })
  const plan = await request('plan.confirm', { taskId, revision: draft.revision })
  const show = () => request('work.show', { taskId })
  await request('test.record', { planTaskId: taskId, testId: 'test', revision: plan.revision, source: 'command',
    command: ['test'], exitCode: 0, status: 'passed', cwd: dir, since: (await show()).cursor })
  await request('task.update', { taskId, revision, patch: { status: 'completed' } })
  const { review, candidates } = await cliRequest('session.inspect', { source })
  assert.equal(candidates[0].status, 'completed')
  assert.equal(candidates[0].role, 'main')
  const closed = await cliRequest('session.close', { source, review, sessionIds: [main.sessionId] })
  assert.deepEqual(closed.closed, [main.sessionId])
  restart()
  assert.equal((await request('plan.show', { taskId })).id, plan.id)
  assert.equal((await show()).checks[0].status, 'passed')
  assert.ok((await show()).events.some(event => event.kind === 'test'))
})

test('reviewed close reports a partial error separately from excluded and closed sessions', async t => {
  const { a, b } = await boundary(t)
  t.mock.method(SessionManager.prototype, 'terminate', ({ pty }) => { setImmediate(() => pty.exit({ signal: 9 })) })
  const { Layout } = require('../dist/runtime/server/layout')
  const kill = Layout.prototype.killSession
  t.mock.method(Layout.prototype, 'killSession', function (id) {
    if (id === b.worker.sessionId) throw new Error('fixture failure')
    kill.call(this, id)
  })
  const source = a.main.source
  const { review } = await cliRequest('session.inspect', { source })
  const result = await cliRequest('session.close', { source, review, sessionIds: [b.worker.sessionId, a.worker.sessionId] })
  assert.deepEqual(result.closed, [a.worker.sessionId])
  assert.deepEqual(result.failed.map(r => r.sessionId), [b.worker.sessionId])
  assert.deepEqual(result.retained.sort(), [source.sessionId, b.main.sessionId].sort())
})

test('reviewed close waits for PTY exit and interrupts only the reviewed turn on a shared server', async t => {
  const { a, b, calls } = await boundary(t)
  const started = Promise.withResolvers()
  t.mock.method(SessionManager.prototype, 'terminate', () => { started.resolve() })
  a.worker.turn('inProgress', 'same-id')
  a.main.turn('inProgress', 'same-id')
  b.worker.turn('inProgress', 'same-id')
  const source = a.main.source
  const { review } = await cliRequest('session.inspect', { source })
  const sessionIds = [a.worker.sessionId]
  let responded = false
  const closing = cliRequest('session.close', { source, review, sessionIds }).then(result => {
    responded = true
    return result
  })
  await started.promise
  const late = await request('tab.addPage', { tabId: a.pane.tabId, cwd: a.main.shell.options.cwd })
  await delay(15)
  assert.equal(responded, false)
  a.worker.shell.exit({ signal: 9 })
  const result = await closing
  assert.deepEqual(result.closed, sessionIds)
  assert.deepEqual(calls.filter(c => c.method === 'turn/interrupt').map(c => c.params),
    [{ threadId: a.worker.threadId, turnId: 'same-id' }])
  assert.deepEqual(calls.filter(c => c.method === 'thread/unsubscribe').map(c => c.params.threadId), [a.worker.threadId])
  assert.deepEqual(result.retained.sort(), [a.main.sessionId, b.main.sessionId, b.worker.sessionId, late.sessionId].sort())
})

test('reviewed close never reports a removed PTY with unconfirmed exit as closed', async t => {
  const { dir, shells } = fixture(t)
  t.mock.method(SessionManager.prototype, 'terminate', () => {})
  const pane = await request('tab.create', { cwd: dir })
  const target = await request('tab.addPage', { tabId: pane.tabId, cwd: dir })
  const agent = { provider: 'codex', conversationId: 'check-exit' }
  shells[0].process = 'codex'
  await request('agent.bind', { ...pane, ...agent, source: 'startup' })
  const source = { ...pane, agent }
  const { review } = await cliRequest('session.inspect', { source })
  const result = await cliRequest('session.close', { source, review, sessionIds: [target.sessionId] })
  assert.deepEqual(result.closed, [])
  assert.equal(result.failed[0].sessionId, target.sessionId)
  assert.match(result.failed[0].reason, /exit could not be confirmed/)
  assert.deepEqual(result.retained, [pane.sessionId])
})

test('standalone CLI edits the linked discussion and plan with filesystem writes denied to the client', async t => {
  const { dir, shells, service, restart } = fixture(t)
  const { id } = await request('task.create', { title: 'Read-only CLI', projectId: dir })
  const pane = await request('tab.create', { cwd: dir, taskId: id })
  shells[0].process = 'codex'
  await request('agent.bind', { ...pane, provider: 'codex', conversationId: 'author', source: 'startup' })

  // The CLI runs in a separate process. Only the server fixture can persist data.
  const runtimeDir = mkdtempSync('/tmp/munni-json-')
  const socket = require('node:net').createServer(peer => service.server.emit('connection', peer))
  t.after(() => {
    socket.close()
    rmSync(runtimeDir, { recursive: true, force: true })
  })
  socket.listen(join(runtimeDir, 'terminal.sock'))
  await require('node:events').once(socket, 'listening')
  const exec = require('node:util').promisify(require('node:child_process').execFile)
  const env = { ...process.env, MUNNI_RUNTIME_DIR: runtimeDir, MUNNI_SESSION_ID: pane.sessionId,
    MUNNI_PANE_ID: pane.paneId, CODEX_THREAD_ID: 'author' }
  const cli = async (args, stdin) => {
    const proc = exec(process.execPath, ['--permission', '--allow-fs-read=*', join(__dirname, '../bin/munni'), ...args, '--json'],
      { cwd: dir, env, timeout: 5000 })
    // Leave stdin open for direct arguments. Any attempt to read it would hang.
    if (stdin !== undefined) proc.child.stdin.end(stdin)
    return JSON.parse((await proc).stdout)
  }
  const branch = rev => ['context', 'branch', id, '--revision', String(rev)]
  const skill = readFileSync(join(__dirname, '../skills/munni-discussion/SKILL.md'), 'utf8')
  const example = skill.match(/--revision 0 --edit-json '([^']+)'/)[1]
  const initial = await cli([...branch(0), '--edit-json', example])
  assert.deepEqual(initial.nodes, [JSON.parse(example).node])
  const decision = { node: { id: 'choice', parentId: 'goal', title: "사용자의 '선택' 유지", kind: '결정',
    summary: ['선택한 주문만 저장'], details: [] } }
  const next = await cli([...branch(initial.revision), '--edit-json', JSON.stringify(decision).replaceAll("'", '\\u0027')])
  assert.deepEqual(next.nodes.at(-1), decision.node)
  await assert.rejects(cli([...branch(1), '--edit-json', '{"currentId":"goal"}']), /Discussion changed/)
  const requestEdit = skill.match(/--edit-json '([^']*"kind":"work-request"[^']*)'/)[1]
  const indexed = await cli([...branch(next.revision), '--edit-json', requestEdit])
  assert.equal(indexed.currentId, next.currentId)
  assert.deepEqual(indexed.nodes.at(-1), JSON.parse(requestEdit).node)
  const restored = await cli([...branch(indexed.revision), '--stdin'], '{"currentId":"goal"}')
  assert.equal(restored.currentId, 'goal')
  assert.equal(restored.revision, 4)
  const update = ['plan', 'update', id, '--current']
  const input = { goal: '선택 유지', approach: '선택한 주문 필터링', phases: [], tests: [], prs: [] }
  const plan = await cli([...update, '--plan-json', JSON.stringify(input)])
  assert.equal(plan.goal, input.goal)
  const edited = await cli([...update, '--file', '-'], JSON.stringify({ ...plan, approach: '필터 검증' }))
  assert.equal(edited.approach, '필터 검증')
  const final = await cli([...update, '--stdin'], JSON.stringify({ ...edited, approach: '검증 후 저장' }))
  assert.equal(final.approach, '검증 후 저장')
  restart()
  assert.deepEqual((await request('work.show', { taskId: id })).discussion, restored)
  assert.deepEqual(await request('plan.show', { taskId: id }), final)
})

test('JSON commands reject missing, conflicting, malformed or oversized input before contacting Munni', async t => {
  fixture(t)
  const branch = (...args) => contextCommand('branch', ['task', '--revision', '0', ...args])
  const update = (...args) => planCommand('update', ['task', ...args])
  for (const [run, flag] of [[branch, '--edit-json'], [update, '--plan-json']]) {
    await assert.rejects(run(), /--stdin/)
    await assert.rejects(run(flag, '{}', '--stdin'), /--stdin/)
    await assert.rejects(run(flag, ''), /Invalid .* JSON/)
    await assert.rejects(run(flag, '{broken'), /Invalid .* JSON/)
    for (const data of ['null', '[]', 'false']) await assert.rejects(run(flag, data), /Expected one JSON object/)
  }
  await assert.rejects(update('--file', 'missing', '--plan-json', '{}'), /--plan-json/)
  await assert.rejects(update('--file', '-', '--stdin'), /--stdin/)
  await assert.rejects(branch('--edit-json', '한'.repeat(180000)), /exceeds 512 KiB/)
  await assert.rejects(update('--plan-json', '한'.repeat(1100000)), /exceeds 3072 KiB/)
  assert.equal(runtime.connectSocket.mock.callCount(), 0)
})

test('discussion stays on the same Task through planning, confirmation, work, handoff and restart', async t => {
  const { workStage } = require('../dist/runtime/shared/context-recovery')
  const { dir, shells, restart } = fixture(t)
  const { id: taskId } = await request('task.create', { title: 'Review', projectId: dir })
  const pane = await request('tab.create', { cwd: dir, taskId })
  const agent = { provider: 'codex', conversationId: 'author' }
  shells[0].process = 'codex'
  await request('agent.bind', { ...pane, ...agent, source: 'startup' })
  const link = { ...pane, agent }
  const show = () => request('work.show', { taskId })
  const plan = () => request('plan.show', { taskId })
  const stage = async () => workStage(await show(), await plan())
  const input = { taskId, link, revision: 0, edit: { node: {
    id: 'goal', parentId: null, kind: '목표', title: '질문에 답하기', summary: ['요청 탭을 찾아야 함'], details: [],
  } } }
  assert.equal(await stage(), 'discussion')
  await assert.rejects(cliRequest('work.discuss', { ...input, link: { ...link, agent: undefined } }))
  const initial = await cliRequest('work.discuss', input)
  const discussion = await cliRequest('work.discuss', { taskId, link, revision: initial.revision,
    edit: { currentId: initial.currentId, node: { id: 'req-answer', kind: 'work-request', parentId: 'goal',
      title: '메인 채팅에서 답변', summary: ['작업자 탭을 찾지 않고 질문에 답변'], details: [] } } })
  assert.equal(discussion.currentId, initial.currentId)
  assert.equal(discussion.nodes.at(-1).kind, 'work-request')
  assert.equal(await stage(), 'planning')
  assert.equal(await plan(), null)
  assert.equal((await show()).nodes.length, 1)
  const draft = await request('plan.update', { taskId, link, plan: {
    goal: 'Review', approach: 'Check', phases: [{ id: 'one', title: 'Check', summary: 'Verify routing' }],
    prs: [], tests: [],
  } })
  assert.equal(draft.status, 'draft')
  assert.deepEqual((await show()).discussion, discussion)
  let active = await request('plan.confirm', { taskId, revision: draft.revision })
  assert.equal(await stage(), 'confirmed')
  assert.equal((await show()).nodes.length, 1)
  assert.equal((await request('session.list')).length, 1)
  const phase = status => request('plan.phaseStatus', { taskId, revision: active.revision, phaseId: 'one', status })
  active = await phase('in_progress')
  assert.equal(await stage(), 'implementing')
  active = await phase('completed')
  assert.equal(await stage(), 'done')
  const handoff = { taskId, link, sessionId: pane.sessionId, kind: 'outcome',
    planId: active.id, planRevision: active.history.at(-1).revision,
    summary: '승인 경로 분리', reason: '메인 사이의 간섭 방지, 분리 테스트 통과', usage: '두 창에서 확인', remaining: '배포' }
  for (const field of ['reason', 'usage', 'remaining'])
    await assert.rejects(request('work.add', { ...handoff, [field]: undefined }), /--reason.*--usage.*--remaining/)
  assert.equal((await show()).nodes[0].outcome, undefined)
  await request('work.add', handoff)
  restart()
  const saved = await show()
  assert.deepEqual(saved.discussion, discussion)
  assert.equal(saved.nodes[0].outcome.usage, '두 창에서 확인')
  assert.equal(saved.nodes[0].outcome.remaining, '배포')
  assert.equal(await stage(), 'done')
})

test('discussion survives a detach, cannot be hidden under another root and follows permanent Task deletion', async t => {
  const { dir, shells } = fixture(t)
  const { id: taskId } = await request('task.create', { title: 'Discuss', projectId: dir })
  const other = await request('task.create', { title: 'Other', projectId: dir })
  const pane = await request('tab.create', { taskId, cwd: dir })
  shells[0].process = 'codex'
  const agent = { provider: 'codex', conversationId: 'original' }
  await request('agent.bind', { ...pane, ...agent, source: 'startup' })
  const discussion = await cliRequest('work.discuss', { taskId, link: { ...pane, agent }, revision: 0,
    edit: { node: { id: 'why', parentId: null, kind: '목표', title: '이력 보존', summary: ['분리 후 복원'], details: [] } } })
  const file = join(dir, 'context', discussion.worktreeId, taskId, 'discussion.json')
  await assert.rejects(request('task.update', { taskId, patch: { parentTaskId: other.id } }), /root/)
  await assert.rejects(request('task.delete', { taskId }), /Detach/)
  await request('task.detach', { taskId, sessionId: pane.sessionId })
  assert.deepEqual((await request('work.show', { taskId })).discussion, discussion)
  assert.equal((await request('work.show', { taskId: other.id })).discussion, undefined)
  assert.ok(existsSync(file))
  await request('task.delete', { taskId })
  assert.equal(existsSync(file), false)
})

test('discussion and desktop reports stay with their owner across independent plans in one workspace', async t => {
  const { a, b, desktop } = await boundary(t)
  const taskId = a.target.taskId
  const edit = { node: { id: 'goal', parentId: null, kind: 'goal', title: 'A', summary: ['A only'], details: [] } }
  const write = source => cliRequest('work.discuss', { taskId, revision: 0, edit, link: source, groupId: source.groupId })
  for (const source of [b.main.source, a.worker.source, { ...a.main.source, groupId: b.main.source.groupId }])
    await assert.rejects(write(source))
  await write(a.main.source)
  await cliRequest('plan.report', { ...a.worker.source, key: 'one', text: 'A is ready' })
  const report = work => work.nodes.find(n => n.worker).report
  const local = await desktop.request('work.show', { taskId })
  assert.equal(local.discussion.nodes[0].title, 'A')
  assert.equal(report(local).text, 'A is ready')
  assert.equal(report(await cliRequest('work.show', { taskId })), undefined)
  const other = await desktop.request('work.show', { taskId: b.target.taskId })
  assert.equal(other.discussion, undefined)
  assert.equal(report(other), undefined)
  const previous = await request('plan.show', { taskId })
  await delay(2)
  const updated = await request('plan.update', { taskId, link: a.main.source,
    plan: { ...previous, approach: 'Different scope' }, reason: 'Re-evaluate workers' })
  await request('plan.confirm', { taskId, revision: updated.revision })
  assert.equal(report(await desktop.request('work.show', { taskId })), undefined)
})

test('a discussion plan with an existing worker requires a separate implementation request for this version', async t => {
  const { dir, shells, connect, last } = await managedFixture(t)
  const { id: taskId } = await request('task.create', { title: 'Goal', projectId: dir })
  const { id: workerId } = await request('task.create', { title: 'Worker', parentTaskId: taskId })
  const main = await connect(await request('tab.create', { taskId }))
  const link = main.source
  await cliRequest('work.discuss', { taskId, revision: 0, link, groupId: link.groupId,
    edit: { node: { id: 'goal', parentId: null, kind: '목표', title: '검토', summary: ['기존 작업자 재사용'], details: [] } } })
  const draft = await request('plan.update', { taskId, link, plan: {
    goal: 'Goal', approach: 'Check', tests: [], prs: [], workers: [{ taskId: workerId, role: 'Worker' }],
    phases: [{ id: 'one', taskId: workerId, title: 'Review', execution: {
      model: 'gpt-6.3-astra', effort: 'high', reason: 'check' } }],
  } })
  const confirmed = await request('plan.confirm', { taskId, revision: draft.revision })
  const launch = revision => cliRequest('plan.launch', { taskId, workerId, revision, link })
  await assert.rejects(launch(confirmed.revision), /구현 요청/)
  await assert.rejects(cliRequest('plan.confirmAssigned', { taskId, revision: confirmed.revision, link, groupId: 'wrong' }))
  assert.equal(shells.length, 1)
  await planCommand('confirm', [taskId, '--assign', '--revision', String(confirmed.revision), '--json'])
  const active = last()
  assert.ok((await request('work.show', { taskId })).nodes[0].implementation)
  assert.equal((await launch(active.revision)).taskId, workerId)
  assert.equal(shells.length, 2)
  const worker = await request('task.get', { taskId: workerId })
  await request('task.update', { taskId: workerId, patch: { status: 'completed' }, revision: worker.revision })
  await delay(2)
  const revised = await request('plan.update', { taskId, link, plan: { ...active, approach: 'Adjusted' }, reason: 'Changed scope' })
  const checked = await request('plan.confirm', { taskId, revision: revised.revision })
  await assert.rejects(launch(checked.revision), /구현 요청/)
  await assert.rejects(request('work.add', { taskId, link, sessionId: main.sessionId, kind: 'outcome',
    planId: checked.id, planRevision: revised.revision, summary: 'Earlier work', reason: 'Previous scope',
    usage: 'Not checked', remaining: 'New scope' }), /waiting for implementation/)
  assert.equal((await request('work.show', { taskId })).nodes[0].outcome, undefined)
})

test('u-boundary: worker reports enter only the owner conversation through the same App Server', { timeout: 15000 }, async t => {
  const { a, b, handlers, desktop, shells, last, dir, texts, events } = await boundary(t)
  const { sessionId } = a.main
  const source = a.worker.source
  const report = { ...source, key: 'one', text: 'private A result' }
  await assert.rejects(cliRequest('plan.report', { ...report, groupId: b.worker.source.groupId }), /managed Codex worker/)
  await assert.rejects(cliRequest('plan.report', { ...report, agent: a.main.agent }), /worker terminal/)
  await assert.rejects(cliRequest('plan.report', { ...report, ...a.main.source }), /assigned worker/)
  await assert.rejects(cliRequest('plan.report', { ...report, paneId: b.worker.paneId }), /worker terminal/)
  const journal = () => JSON.parse(readFileSync(join(dir, 'work/inbox.json'))).messages
  handlers.set(a.main.threadId, () => ({ turn: { id: 'delivered' } }))
  handlers.set(a.worker.threadId, () => ({ turn: { id: 'dispatch' } }))
  await a.dispatch()
  assert.equal(texts(a.worker).length, 1)
  await desktop.request('session.attach', { sessionId })
  await desktop.request('session.composition', { sessionId, active: true })
  process.env.MUNNI_SESSION_ID = source.sessionId
  process.env.MUNNI_PANE_ID = source.paneId
  process.env.MUNNI_CODEX_GROUP = source.groupId
  process.env.CODEX_THREAD_ID = a.worker.threadId
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tick = async () => {
    t.mock.timers.tick(3100)
    await new Promise(setImmediate)
  }
  await planCommand('report', [report.text, '--key', report.key, '--json'])
  assert.deepEqual(last(), { id: 1, created: true })
  assert.deepEqual(await cliRequest('plan.report', report), { id: 1, created: false })
  assert.equal(journal()[0].text, report.text)
  await tick()
  assert.equal(texts(a.main).length, 0)
  await desktop.request('session.composition', { sessionId, active: false })
  a.main.turn('inProgress')
  await tick()
  assert.equal(texts(a.main).length, 0)
  a.main.event('item/commandExecution/requestApproval', { turnId: 'shared', itemId: 'main', command: 'pwd' }, 2)
  await tick()
  assert.equal(texts(a.main).length, 0)
  a.main.event('serverRequest/resolved', { requestId: 2 })
  a.main.turn('completed')
  await desktop.request('session.write', { sessionId, data: '\x1b[<35;1;2M' })
  await tick()
  assert.equal(texts(a.main).length, 1)
  assert.match(texts(a.main)[0], /private A result/)
  assert.ok(journal()[0].deliveredAt)
  assert.deepEqual(texts(b.main), [])
  assert.deepEqual(texts(b.worker), [])
  assert.doesNotMatch(JSON.stringify(events), /private A result/)
  assert.deepEqual(shells.flatMap(s => s.writes), ['\x1b[<35;1;2M'])
})

test('inline chat: only the owner sees the named child completion, independently of reports and live tabs', async t => {
  const { a, b, desktop, events } = await boundary(t)
  const read = member => desktop.request('chat.read', { ...member.source, main: true })
  const taskId = a.worker.source.taskId
  const task = await request('task.get', { taskId })
  await cliRequest('plan.report', { ...a.worker.source, key: 'progress', text: '작업 완료 여부를 확인 중' })
  assert.equal((await read(a.main)).activity, undefined)
  const start = events.length
  const done = await request('task.update', { taskId, revision: task.revision, patch: { status: 'completed' } })
  const snapshot = await read(a.main)
  assert.equal(snapshot.activity.length, 1)
  assert.equal(snapshot.activity[0].kind, 'completed')
  assert.equal(snapshot.activity[0].title, task.title)
  assert.equal(snapshot.activity[0].at, done.updatedAt)
  assert.doesNotMatch(JSON.stringify(snapshot), /작업 완료 여부를 확인 중/)
  assert.ok(events.slice(start).some(e => e.event === 'quick.changed' && e.sessionId === a.main.sessionId))
  assert.equal((await read(b.main)).activity, undefined)
  assert.equal((await read(a.worker)).activity, undefined)
  await a.worker.close()
  assert.deepEqual((await read(a.main)).activity, snapshot.activity)
  const edit = await request('task.update', { taskId, patch: { description: '설명 수정' } })
  assert.deepEqual((await read(a.main)).activity, snapshot.activity)
  await request('task.update', { taskId, revision: edit.revision, patch: { status: 'in_progress' } })
  assert.equal((await read(a.main)).activity, undefined)
})

test('u-boundary: worker questions and approval decisions return to the requesting thread from main chat', async t => {
  const { a, b, desktop } = await boundary(t)
  const { CodexLive } = require('../dist/runtime/runtime/codex-live')
  const answers = []
  t.mock.method(CodexLive.prototype, 'respond', (event, value) => answers.push([event.params.threadId, event.id, value]))
  const chat = member => desktop.request('chat.read', { ...member.source, main: true })
  const respond = (member, snapshot, ref, answer) => desktop.request('chat.respond', {
    ...member.source, main: true, conversation: snapshot.conversation, ref, answer,
  })
  for (const { worker } of [a, b]) {
    worker.turn('inProgress')
    worker.event('item/tool/requestUserInput', { itemId: 'question', turnId: 'shared',
      questions: [{ id: 'choice', question: '대상?', options: [{ label: 'dev' }] }] }, 1)
    worker.event('item/commandExecution/requestApproval', { itemId: 'cmd', turnId: 'shared', command: 'pwd' }, 2)
  }
  const own = await chat(a.main)
  const other = await chat(b.main)
  const [question, approval] = own.requests
  assert.deepEqual(own.requests.map(r => r.kind), ['questions', 'command'])
  await assert.rejects(respond(b.main, other, approval.ref, { decision: 'accept' }))
  await respond(a.main, own, question.ref, { answers: ['dev'] })
  await respond(a.main, own, approval.ref, { decision: 'decline' })
  assert.deepEqual(answers, [
    [a.worker.threadId, 1, { answers: { choice: { answers: ['dev'] } } }],
    [a.worker.threadId, 2, { decision: 'decline' }],
  ])
  assert.deepEqual((await chat(a.main)).requests, [])
  const [answered] = (await chat(a.main)).activity
  assert.deepEqual(answered.titles, ['대상?'])
  assert.equal(answered.name, question.name)
  assert.equal(answered.own, false)
  assert.equal((await chat(b.main)).activity, undefined)
  assert.equal((await chat(b.main)).requests.length, 2)
  assert.deepEqual(a.worker.shell.writes, [])
})

test('standalone MCP approval and terminal-only async question keep the worker waiting independently', async t => {
  const { a, b, desktop } = await boundary(t)
  const state = async member => (await desktop.request('layout.snapshot', {})).sessions.find(s => s.id === member.sessionId)
  const cards = async () => (await desktop.request('chat.read', { ...a.main.source, main: true })).requests
  a.worker.event('mcpServer/elicitation/request', { turnId: null, mode: 'form', serverName: 'local',
    message: '확인', requestedSchema: { type: 'object', properties: {} } }, 70)
  assert.deepEqual((await cards()).map(r => r.kind), ['confirmation'])
  assert.equal((await state(a.worker)).agentWait?.kind, 'permission')
  assert.equal((await state(b.worker)).agentWait, undefined)
  a.worker.turn('inProgress')
  a.worker.event('item/tool/requestUserInput', { turnId: 'shared', itemId: 'q', isBlocking: false,
    questions: [{ id: 'q', question: 'terminal-only title', isSecret: true }] }, 71)
  assert.deepEqual((await cards()).map(r => r.kind), ['confirmation', 'terminal'])
  a.worker.event('serverRequest/resolved', { requestId: 70 })
  const pending = await state(a.worker)
  assert.equal(pending.agentWait?.kind, 'question')
  assert.equal(pending.agentState, 'running')
  assert.doesNotMatch(JSON.stringify([pending.agentWait, await cards()]), /terminal-only title/)
  a.worker.event('serverRequest/resolved', { requestId: 71 })
  assert.equal((await state(a.worker)).agentWait, undefined)
  assert.equal((await state(a.worker)).agentState, 'running')
})

test('main can answer a waiting worker while a separate command approval stays open on that thread', async t => {
  const { a, b, desktop, calls } = await boundary(t)
  const { CodexLive } = require('../dist/runtime/runtime/codex-live')
  const approvals = []
  t.mock.method(CodexLive.prototype, 'respond', (event, value) => approvals.push([event.params.threadId, event.id, value]))
  const read = member => desktop.request('chat.read', { ...member.source, main: true })
  const { sessionId, threadId, source: { taskId } } = a.worker
  const state = async () => (await desktop.request('layout.snapshot', {})).sessions.find(s => s.id === sessionId)
  const ask = id => a.worker.event('item/completed', { turnId: 'shared', item: {
    type: 'agentMessage', id, delivery: 'async', text: '', questions: [{ title: '색상?', options: ['민트', '보라'] }],
  } })
  a.worker.turn('inProgress')
  ask('color')
  assert.equal((await state()).agentWait.kind, 'question')
  const note = await request('work.add', { taskId, sessionId, kind: 'question', summary: '색상 대기' })
  assert.equal((await read(a.worker)).state, 'waiting')
  const { conversation, requests: [question] } = await read(a.main)
  const reply = (ref, answer) => desktop.request('chat.respond', {
    ...a.main.source, main: true, conversation, ref, answer,
  })
  const color = { answers: ['보라'] }
  const steers = () => calls.filter(c => c.method === 'turn/steer')
  await desktop.request('session.attach', { sessionId })
  await desktop.request('session.composition', { sessionId, active: true })
  await assert.rejects(reply(question.ref, color))
  assert.equal(steers().length, 0)
  await desktop.request('session.composition', { sessionId, active: false })
  await reply(question.ref, color)
  await assert.rejects(reply(question.ref, color))
  await request('work.add', { taskId, kind: 'resolution', resolves: note.seq, summary: '보라' })
  assert.equal((await state()).agentState, 'running')
  assert.equal((await state()).agentWait, undefined)

  for (const first of ['question', 'approval']) {
    ask(first)
    const id = first === 'question' ? 31 : 32
    a.worker.event('item/commandExecution/requestApproval', { itemId: 'cmd-' + id, turnId: 'shared', command: 'pwd' }, id)
    const cards = (await read(a.main)).requests
    assert.deepEqual(cards.map(r => r.kind), ['async', 'command'])
    assert.deepEqual((await read(b.main)).requests, [])
    const [q, cmd] = cards
    assert.equal(q.paneId, cmd.paneId)
    const approve = async () => {
      await reply(cmd.ref, { decision: 'accept' })
      a.worker.event('serverRequest/resolved', { requestId: id })
    }
    if (first === 'question') {
      await reply(q.ref, color)
      assert.equal(approvals.length, 0)
      assert.deepEqual((await read(a.main)).requests.map(r => r.ref), [cmd.ref])
      assert.equal((await state()).agentState, 'waiting')
      await approve()
    } else {
      await approve()
      assert.deepEqual((await read(a.main)).requests.map(r => r.ref), [q.ref])
      assert.equal((await state()).agentWait.kind, 'question')
      await reply(q.ref, color)
    }
    assert.deepEqual((await read(a.main)).requests, [])
    assert.equal((await state()).agentState, 'running')
    assert.equal((await state()).agentWait, undefined)
  }
  assert.deepEqual(approvals, [31, 32].map(id => [threadId, id, { decision: 'accept' }]))
  assert.deepEqual(steers().map(({ params }) => {
    assert.equal(params.threadId, threadId)
    assert.equal(params.expectedTurnId, 'shared')
    return JSON.parse(params.input[0].text.split('\n')[1])[0]
  }), ['color', 'question', 'approval'].map(questionItemId => ({ answer: '보라', question: '색상?', questionItemId })))
  assert.deepEqual(a.worker.shell.writes, [])
})

test('u-boundary: only the original owner sees a worker request and a plan edit revokes it', async t => {
  const { a, b, desktop } = await boundary(t)
  const chat = member => desktop.request('chat.read', { ...member.source, main: true })
  a.worker.turn('inProgress')
  a.worker.event('item/commandExecution/requestApproval', { turnId: 'shared', itemId: 'c', command: 'pwd' }, 7)
  const snapshot = await chat(a.main)
  assert.deepEqual(snapshot.requests.map(r => [r.own, r.kind, r.paneId]), [[false, 'command', a.worker.paneId]])
  assert.equal((await chat(a.worker)).requests[0].own, true)
  assert.deepEqual((await chat(b.main)).requests, [])
  const { taskId } = a.target
  const plan = await request('plan.show', { taskId })
  await request('plan.update', { taskId, link: a.main.source, plan: { ...plan, goal: 'changed assignment' } })
  assert.deepEqual((await chat(a.main)).requests, [])
  await assert.rejects(desktop.request('chat.respond', { ...a.main.source, main: true,
    ref: snapshot.requests[0].ref, conversation: snapshot.conversation, answer: { decision: 'accept' } }))
  await assert.rejects(cliRequest('plan.report', { ...a.worker.source, key: 'revoked', text: 'invalid' }), /assigned/)
  assert.equal((await chat(a.worker)).requests[0].own, true)
  const updated = await request('plan.show', { taskId })
  await request('plan.confirm', { taskId, revision: updated.revision })
  assert.equal((await chat(a.main)).requests[0].ref, snapshot.requests[0].ref)
})

test('u-boundary: replacing the author before acceptance and rejecting another plan leave no delivery', { timeout: 15000 }, async t => {
  const { a, b, desktop, launch, handlers, shells } = await boundary(t)
  const started = Promise.withResolvers()
  const reply = Promise.withResolvers()
  handlers.set(a.main.threadId, () => { started.resolve(); return reply.promise })
  const pending = desktop.request('plan.implementAssigned', a.target)
  await started.promise
  assert.equal(await a.receipt(), undefined)
  await assert.rejects(desktop.request('plan.implement', b.target), /unavailable/)
  assert.equal(await b.receipt(), undefined)
  await a.main.close()
  const replacement = await launch(a.pane)
  assert.notEqual(replacement.threadId, a.main.threadId)
  reply.resolve({ turn: { id: 'shared', status: 'inProgress' } })
  await assert.rejects(pending)
  a.main.turn('inProgress')
  a.main.turn('completed')
  assert.equal(await a.receipt(), undefined)
  const state = (await desktop.request('layout.snapshot', {})).sessions.find(s => s.id === replacement.sessionId)
  assert.equal(state.agentState, 'idle')
  handlers.set(b.main.threadId, () => ({ turn: { id: 'shared' } }))
  await desktop.request('plan.implement', b.target)
  assert.equal((await b.receipt()).sessionId, b.main.sessionId)
  assert.ok(shells.every(shell => !shell.writes.length))
})

test('u-boundary: two plans isolate worker input, approval waits, late hooks and duplicate completion', { timeout: 15000 }, async t => {
  const { a, b, desktop, handlers, events, calls } = await boundary(t)
  const { RequestStore } = require('../dist/runtime/server/request-store')
  const finish = t.mock.method(RequestStore.prototype, 'finish')
  const started = Promise.withResolvers()
  const accepted = Promise.withResolvers()
  handlers.set(a.worker.threadId, () => { started.resolve(); return accepted.promise })
  let delivered = false
  const dispatch = a.dispatch().then(result => { delivered = true; return result })
  await started.promise
  await request('session.list')
  assert.equal(delivered, false)
  accepted.resolve({ turn: { id: 'shared' } })
  assert.equal((await dispatch).turnId, 'shared')
  const state = async pane => (await desktop.request('layout.snapshot', {})).sessions.find(s => s.id === pane.sessionId).agentState
  const control = (from, to) => ({ sessionId: to.sessionId, source: from.source, fromSessionId: from.sessionId })
  const target = control(a.main, b.worker)
  for (const method of ['session.read', 'session.write', 'session.rename', 'session.kill']) {
    for (const from of [a.main, a.worker]) {
      await assert.rejects(cliRequest(method, { ...control(from, b.worker), name: 'wrong', data: 'wrong\r' }), /assigned workers/)
    }
    await assert.rejects(cliRequest(method, { sessionId: b.worker.sessionId, data: 'unknown' }), /calling terminal/)
  }
  await assert.rejects(cliRequest('server.info', { desktop: b.worker.sessionId }), /Invalid desktop/)
  await assert.rejects(cliRequest('layout.snapshot', { watch: true }), /unavailable/)
  await assert.rejects(cliRequest('plan.implement', a.target), /unavailable/)
  await assert.rejects(cliRequest('session.attach', target), /unavailable/)
  await assert.rejects(cliRequest('chat.stop', { ...b.worker.source, main: true }), /unavailable/)
  await assert.rejects(cliRequest('session.write', { ...target, fromSessionId: b.main.sessionId }), /calling terminal/)
  await assert.rejects(cliRequest('session.read', { ...target, source: { ...a.main.source, groupId: b.main.source.groupId } }))
  await assert.rejects(cliRequest('session.write', { ...control(a.worker, a.main), data: 'report' }), /plan report/)
  assert.match(await cliRequest('session.read', control(a.main, a.worker)), /Type a message/)
  const bChat = await desktop.request('chat.read', { ...b.worker.source, main: true })
  await assert.rejects(desktop.request('chat.send', {
    ...b.worker.source, main: true, conversation: bChat.conversation, text: 'reject',
  }), /거절/)
  assert.deepEqual(b.worker.shell.writes, [])
  await desktop.request('session.write', { sessionId: b.worker.sessionId, data: 'user\r' })
  assert.deepEqual(b.worker.shell.writes, ['user\r'])
  for (const worker of [a.worker, b.worker]) {
    worker.turn('inProgress')
    worker.event('item/commandExecution/requestApproval', { turnId: 'shared' }, 1)
    assert.equal(await state(worker), 'waiting')
  }
  a.worker.event('serverRequest/resolved', { requestId: 1 })
  assert.equal(await state(a.worker), 'running')
  assert.equal(await state(b.worker), 'waiting')
  await cliRequest('session.write', { ...control(a.main, a.worker), data: 'follow up\r' })
  const steer = calls.filter(call => call.method === 'turn/steer')
  assert.equal(steer.length, 1)
  assert.equal(steer[0].params.threadId, a.worker.threadId)
  assert.equal(steer[0].params.expectedTurnId, 'shared')
  assert.deepEqual(a.worker.shell.writes, [])
  a.worker.turn('completed')
  a.worker.turn('completed')
  a.worker.turn('inProgress')
  a.worker.shell.output('\x1b]7501;state=working:app=codex\x1b\\')
  await cliRequest('agent.signal', { ...a.worker.source, ...a.worker.agent, turnId: 'shared', signal: 'permission' })
  assert.equal(await state(a.worker), 'done')
  assert.equal(events.filter(e => e.event === 'agent.state' && e.sessionId === a.worker.sessionId && e.state === 'done').length, 1)
  assert.ok(events.some(e => e.event === 'quick.changed' && e.sessionId === a.worker.sessionId))
  a.worker.turn('inProgress', 'next')
  a.worker.turn('completed')
  await cliRequest('agent.signal', { ...a.worker.source, ...a.worker.agent, turnId: 'shared', signal: 'stop' })
  assert.equal(await state(a.worker), 'running')
  assert.equal(finish.mock.calls.filter(c => c.arguments[0] === a.worker.sessionId).length, 1)
  await desktop.request('session.write', { sessionId: a.worker.sessionId, data: '/resume\r' })
  await assert.rejects(cliRequest('session.read', control(a.main, a.worker)))
  await assert.rejects(cliRequest('session.write', { ...control(a.main, a.worker), data: 'stale\r' }))
  assert.equal(await state(b.worker), 'waiting')
  assert.deepEqual(a.worker.shell.writes, ['/resume\r'])
  assert.equal(await state(a.worker), undefined)
  await desktop.request('session.write', { sessionId: b.worker.sessionId, data: '/resume\r' })
  const bSession = (await desktop.request('layout.snapshot', {})).sessions.find(s => s.id === b.worker.sessionId)
  assert.equal(bSession.agentWait, undefined)
  assert.equal(await state(b.worker), undefined)
})

test('u-boundary: shutdown saves the latest foreground links once before PTY exits', async t => {
  const { dir, shells, restart } = await workspaceFixture(t)
  const split = () => JSON.parse(readFileSync(join(dir, 'layout.json'), 'utf8')).tabs[0].pages[0]
  assert.equal(split().second.agent.conversationId, 'thread-a')
  const save = t.mock.method(require('../dist/runtime/runtime/layout-store'), 'saveLayout')
  shells[0].process = 'zsh'
  restart()
  assert.equal(save.mock.callCount(), 1)
  assert.equal(split().second.agent, undefined)
  assert.equal(split().first.agent.conversationId, 'thread-b')
})

test('u-boundary: shutdown preserves a replaced layout with duplicate tabs after restart', async t => {
  const { dir, shells, restart } = fixture(t)
  await request('tab.create', { cwd: dir })
  restart()
  const file = join(dir, 'layout.json')
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  saved.tabs.push(saved.tabs[0])
  const invalid = JSON.stringify(saved)
  writeFileSync(file + '.new', invalid)
  require('node:fs').renameSync(file + '.new', file)
  const count = shells.length
  restart()
  assert.equal(readFileSync(file, 'utf8'), invalid)
  assert.equal(shells.length, count)
  assert.deepEqual(await request('layout.snapshot', {}), { sessions: [], tabs: [] })
})

test('u-boundary: pruning on shutdown preserves a future layout for recovery on the next edit', async t => {
  const { dir, shells, restart } = await workspaceFixture(t)
  const file = join(dir, 'layout.json')
  const future = '{"version":99,"tabs":[]}\n'
  writeFileSync(file, future)
  shells[0].process = 'zsh'
  const count = shells.length
  restart()
  assert.equal(readFileSync(file, 'utf8'), future)
  assert.equal(shells.length, count)
  await request('tab.create', { cwd: dir })
  const backups = readdirSync(dir).filter(name => name.startsWith('layout-recovery-'))
  assert.deepEqual(backups.map(name => readFileSync(join(dir, name), 'utf8')), [future])
})
