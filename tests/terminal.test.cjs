const test = require('node:test')
const assert = require('node:assert/strict')
const { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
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
const { request } = require('../dist/runtime/cli/common')
const { layoutCommand } = require('../dist/runtime/cli/layout')
const { sessionCommand } = require('../dist/runtime/cli/session')
const { taskCommand } = require('../dist/runtime/cli/task')
const { planCommand } = require('../dist/runtime/cli/plan')
const { sessionStart } = require('../dist/runtime/cli/resume')

// Keep the real framing, handshake, handlers and stores. No user socket or login shell.
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'munni-service-')))
  let service = createTerminalServer(dir)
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
  const keys = ['MUNNI_SESSION_ID', 'MUNNI_PANE_ID', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID']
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
    service = createTerminalServer(dir)
  }
  return { dir, shells, warnings, restart, last: () => JSON.parse(output.at(-1)) }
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
  const socket = await runtime.connectSocket()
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

function hook(pane, provider, session_id, source) {
  process.env.MUNNI_SESSION_ID = pane.sessionId
  process.env.MUNNI_PANE_ID = pane.paneId
  return sessionStart(provider, Readable.from([Buffer.from(JSON.stringify({
    hook_event_name: 'SessionStart', session_id, source, transcript_path: '/sensitive/private/file',
  }))]))
}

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

test('concurrent send --enter commands submit one complete message each', async t => {
  const { shells, dir } = fixture(t)
  const { sessionId } = await request('tab.create', { cwd: dir })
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
