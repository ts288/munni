const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } = require('node:fs')
const { hostname, tmpdir } = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { Screen } = require('../dist/runtime/runtime/screen')
const { Screens } = require('../dist/runtime/main/screens')
const { terminalLinks } = require('../dist/runtime/main/terminal-links')

const osc = (href, label) => '\x1b]8;;' + href + '\x07' + label + '\x1b]8;;\x07'

test('OSC 8 links follow their cells across split writes, wide text, scrollback and replacement', t => {
  const screen = new Screen()
  t.after(() => screen.dispose())
  screen.resize(32, 3, 8, 20)
  const a = 'https://example.org/one'
  const b = 'https://example.org/two'
  screen.write('한글 \x1b]8;id=1;https://example')
  screen.write('.org/one\x1b\\첫 링크\x1b]8;;\x1b\\' + osc(b, 'Docs') + '.')
  const links = () => screen.frame().lines.flat().filter(run => run.href)
  assert.equal(links().filter(run => run.href === a).map(run => run.text).join(''), '첫 링크')
  assert.equal(links().find(run => run.href === b).text, 'Docs')
  screen.write('\r\n2\r\n3\r\n4')
  assert.equal(links().length, 0)
  screen.wheel(-1, 0, 0, 1)
  assert.equal(links()[0].href, a)
  screen.wheel(1, 0, 0, 1)
  screen.write('\x1b[2J\x1b[H' + osc(b, 'Docs') + '\rDocs')
  assert.equal(links().length, 0)
})

test('plain links span colors and soft wraps without changing text, grid widths or hard line breaks', t => {
  const screen = new Screen()
  t.after(() => screen.dispose())
  screen.resize(22, 9, 8, 20)
  const url = 'https://example.org/한글_(one)?a=1&b=2#top'
  screen.write('링크 (' + url.replace('example', '\x1b[31mexample\x1b[0m') + ').\r\n')
  screen.write('http://localhost:3000/\r\nnext\r\n<https://a.test> src/문서.ts:5:2')
  const frame = screen.frame()
  const grid = () => frame.lines.map(row => [row.map(run => run.text).join(''), row.reduce((n, run) => n + run.width, 0)])
  const before = grid()
  const targets = terminalLinks(frame)
  assert.deepEqual(grid(), before)
  assert.deepEqual([...targets.keys()], [url, 'http://localhost:3000/', 'https://a.test', 'src/문서.ts:5:2'])
  assert.equal(targets.get(url).url, new URL(url).href)
  assert.equal(frame.lines.flat().filter(r => r.href === url).map(r => r.text).join(''), url)
  assert.equal(targets.get('src/문서.ts:5:2').file, 'src/문서.ts')
})

test('both the label and destination of a printed Markdown link open its target', t => {
  const screen = new Screen()
  t.after(() => screen.dispose())
  screen.resize(32, 5, 8, 20)
  const url = 'https://example.org/docs_(test)'
  const path = 'src/ui/App.tsx#L4'
  screen.write('[문서 보기](' + url + ')와 [App.tsx](' + path + ')')
  const frame = screen.frame()
  const links = terminalLinks(frame)
  assert.deepEqual([...links.keys()], [url, path])
  const textFor = href => frame.lines.flat().filter(run => run.href === href).map(run => run.text).join('')
  assert.equal(textFor(url), '문서 보기' + url)
  assert.equal(textFor(path), 'App.tsx' + path)
})

test('Codex screenshot links accept this computer’s hostname and reject other machines', t => {
  const screen = new Screen()
  t.after(() => screen.dispose())
  screen.resize(39, 5, 8, 20)
  const host = hostname().toUpperCase()
  const file = '/tmp/heading%20980.png'
  const local = 'file://' + host + file
  const foreign = 'file://other.' + host + file
  const label = '변경된 화면 보기'
  screen.write('\x1b[4;34m' + osc(local, label) + '\r\n' + osc(foreign, label) + '\x1b[0m')
  const frame = screen.frame()
  const links = terminalLinks(frame)
  assert.deepEqual(links.get(local), { file: '/tmp/heading 980.png' })
  assert.equal(frame.lines[0].filter(run => run.href === local).map(run => run.text).join(''), label)
  assert.equal(links.has(foreign), false)
  assert.equal(frame.lines[1].some(run => run.href), false)
})

test('the desktop only opens current, supported targets from the requested terminal', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'munni-links-')))
  const file = join(dir, '문 서.md')
  writeFileSync(file, 'text')
  writeFileSync(join(dir, 'run.sh'), 'exit', { mode: 0o755 })
  symlinkSync(join(dir, 'run.sh'), join(dir, 'doc.md'))
  writeFileSync(join(dir, 'README.md'), 'read')
  const url = pathToFileURL(file).href + '#L12'
  const invalid = ['javascript:alert(1)', 'data:text/html,hello', 'file://remote/a.md', 'file:///bad%00path.md',
    'vscode://command/test', 'https://name:password@example.org/', 'file:///tmp/open.command']
  const screens = new Screens({ request: async (method, params) => {
    if (method === 'session.list') return [{ id: 'a', agentCwd: dir, initialCwd: '/' }]
    if (method === 'session.attach') return { sequence: 0, rows: 16, cols: 56, history: params.sessionId !== 'a' ? '' :
      [osc(url, 'Doc'), 'README.md#L2 run.sh doc.md', ...invalid.map(ref => osc(ref, 'https://fake.test'))].join('\r\n') }
  } }, () => {})
  t.after(() => { screens.clear(); rmSync(dir, { recursive: true, force: true }) })
  await screens.attach('a')
  await screens.attach('b')
  screens.frame('b')
  const { lines } = screens.frame('a')
  assert.deepEqual(lines.flat().filter(run => run.href).map(run => run.href), [url, 'README.md#L2', 'run.sh', 'doc.md'])
  assert.deepEqual(await screens.link('a', url), { file })
  assert.deepEqual(await screens.link('a', 'README.md#L2'), { file: join(dir, 'README.md') })
  for (const ref of ['run.sh', 'doc.md']) await assert.rejects(screens.link('a', ref), /non-executable/)
  for (const ref of [...invalid, 'https://fake.test', 'https://not-on-screen.test']) {
    await assert.rejects(screens.link('a', ref), /no longer visible/)
  }
  await assert.rejects(screens.link('b', url), /no longer visible/)
  screens.output({ sessionId: 'a', sequence: 1, data: '\x1b[2J' })
  screens.frame('a')
  await assert.rejects(screens.link('a', url), /no longer visible/)
})
// Use real terminal-server framing, launch leases, group membership and Task
// storage. Replace only the PTY, the provider responses and history reads.
async function codexTerminals(t) {
  const { randomUUID, createHash } = require('node:crypto')
  const { once } = require('node:events')
  const { Readable } = require('node:stream')
  const { setImmediate: flush } = require('node:timers/promises')
  const { connectSocket, runtimePaths } = require('../dist/runtime/runtime/paths')
  const { readMessages, sendMessage } = require('../dist/runtime/runtime/socket')
  const { CodexLive } = require('../dist/runtime/runtime/codex-live')
  const { createTerminalServer } = require('../dist/runtime/server/service')
  const { QuickChat } = require('../dist/runtime/server/quick-chat')
  const { WorkStore } = require('../dist/runtime/server/work-store')
  const { PlanStore } = require('../dist/runtime/server/plan-store')
  const { request } = require('../dist/runtime/cli/common')
  const { sessionStart } = require('../dist/runtime/cli/resume')
  const { currentPane } = require('../dist/runtime/cli/caller')
  const dir = realpathSync(mkdtempSync('/tmp/mb-'))
  const original = { ...process.env }
  const keys = ['MUNNI_SESSION_ID', 'MUNNI_PANE_ID', 'MUNNI_CODEX_GROUP', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID']
  function identity(env = {}) {
    for (const key of keys) delete process.env[key]
    Object.assign(process.env, env)
  }
  identity()
  process.env.MUNNI_RUNTIME_DIR = dir
  process.env.CODEX_HOME = join(dir, 'old-server-home')
  process.env.MUNNI_CODEX_MANAGED = '1'
  const launches = new Map()
  const processes = require('node:child_process')
  const spawn = processes.spawn
  t.mock.method(processes, 'spawn', (file, args, options) => {
    assert.equal(file, join(__dirname, 'helpers/codex-app-server.cjs'))
    for (const key of ['MUNNI_SESSION_ID', 'MUNNI_PANE_ID', 'MUNNI_TAB_ID', 'MUNNI_TASK_ID', 'MUNNI_CODEX_LAUNCH', 'CODEX_THREAD_ID'])
      assert.equal(options.env[key], undefined)
    assert.equal(options.env.CODEX_HOME, undefined)
    assert.ok(options.env.MUNNI_CODEX_GROUP)
    launches.set(args[2], options.env.MUNNI_CODEX_GROUP)
    return spawn(file, args, options)
  })
  const shells = new Map()
  t.mock.method(require('node-pty'), 'spawn', (file, args, { env }) => {
    const shell = { args, env, onData() {}, onExit(fn) { this.exit = fn }, writes: [], write(data) { this.writes.push(data) } }
    shells.set(env.MUNNI_SESSION_ID, shell)
    return shell
  })
  t.mock.method(QuickChat.prototype, 'start', () => {})
  const bind = t.mock.method(QuickChat.prototype, 'bind', () => {})
  const signals = t.mock.method(QuickChat.prototype, 'signal', () => {})
  const calls = []
  const before = []
  t.mock.method(CodexLive.prototype, 'request', async (method, params) => {
    calls.push({ method, params })
    if (['thread/start', 'thread/resume', 'thread/fork'].includes(method)) {
      const id = method === 'thread/resume' ? params.threadId : randomUUID()
      await before.shift()?.(id)
      return { thread: { id } }
    }
    return {}
  })
  const service = createTerminalServer(dir)
  const { server, codex } = service
  const sockets = []
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    for (const shell of shells.values()) shell.exit({ exitCode: 1 })
    await codex.stop()
    server.close()
    for (const key of [...keys, 'CODEX_HOME', 'MUNNI_RUNTIME_DIR', 'MUNNI_CODEX_MANAGED', 'MUNNI_TAB_ID', 'MUNNI_TASK_ID']) {
      if (original[key] === undefined) delete process.env[key]
      else process.env[key] = original[key]
    }
    rmSync(dir, { recursive: true, force: true })
  })
  server.listen(runtimePaths().socket)
  await once(server, 'listening')
  const task = await request('task.create', { projectId: dir, title: 'author' })
  const main = await request('tab.create', { taskId: task.id, cwd: dir })
  assert.equal(codex.session(main.sessionId), undefined)
  const tab = () => request('tab.create', { cwd: dir })
  const lookup = conversationId => request('agent.lookup', { provider: 'codex', conversationId })
  const hook = (id, name = 'SessionStart') => sessionStart('codex', Readable.from([
    JSON.stringify({ hook_event_name: name, session_id: id, source: 'startup' }),
  ]))
  async function launch(pane, overrides = {}) {
    const { sessionId, paneId } = pane
    const socket = await connectSocket(runtimePaths().socket)
    sockets.push(socket)
    const shell = shells.get(sessionId)
    const params = { sessionId, paneId, executable: join(__dirname, 'helpers/codex-app-server.cjs'),
      capability: shell.env.MUNNI_CODEX_LAUNCH, path: process.env.PATH, cwd: dir, home: dir,
      purpose: 'direct', mode: 'start', roots: [], ...overrides }
    const result = await new Promise((resolve, reject) => {
      readMessages(socket, message => {
        if (message.id === 1) message.ok ? resolve(message.result) : reject(new Error(message.error))
      })
      sendMessage(socket, { id: 1, method: 'codex.launch', params })
    })
    const member = codex.session(sessionId)
    const set = calls.findLast(call => call.params.config?.shell_environment_policy.set.MUNNI_SESSION_ID === sessionId)
    const env = { ...set.params.config.shell_environment_policy.set, CODEX_THREAD_ID: result.threadId }
    assert.equal(env.MUNNI_CODEX_GROUP, launches.get(result.remote))
    return { ...result, member, env, close: async () => {
      socket.destroy()
      for (let i = 0; i < 100 && codex.session(sessionId) === member; i++) await flush()
      assert.notEqual(codex.session(sessionId), member)
    } }
  }
  const author = await launch(main)
  const ref = createHash('sha256').update('codex/' + author.threadId).digest('hex')
  async function worker() {
    const child = await request('task.create', { parentTaskId: task.id, title: 'worker' })
    const plan = { status: 'confirmed', revision: 1, workers: [{ taskId: child.id, dependsOn: [], worktree: dir }],
      phases: [{ id: 'phase', taskId: child.id, execution: { model: 'gpt-6.3-astra', effort: 'high' } }] }
    t.mock.method(PlanStore.prototype, 'show', id => id === task.id ? plan : null)
    t.mock.method(WorkStore.prototype, 'show', () => ({ nodes: [{ id: task.id, mainRef: ref }] }))
    const pane = await request('plan.launch', {
      taskId: task.id, workerId: child.id, revision: 1,
      link: { ...main, agent: { provider: 'codex', conversationId: author.threadId } },
    })
    return { child, pane, start: () => launch(pane, { purpose: 'worker', model: pane.model, effort: pane.effort }) }
  }
  return { dir, task, main, author, launch, tab, worker, lookup, identity, currentPane, hook, signals, calls, before, bind, request }
}

test('u-binding: reverse hooks cannot reassign either pane or deliver skills twice', { timeout: 12000 }, async t => {
  const f = await codexTerminals(t)
  const { main, author, calls, before, bind, identity, currentPane, lookup, request, hook, signals } = f
  const { pane, child, start } = await f.worker()
  const group = { MUNNI_CODEX_GROUP: author.env.MUNNI_CODEX_GROUP }
  identity(group)
  before.push(async id => {
    assert.equal(await hook(id), undefined)
    assert.equal(await lookup(id), null)
    assert.equal((await lookup(author.threadId)).sessionId, main.sessionId)
  })
  const worker = await start()
  assert.equal(worker.remote, author.remote)
  assert.notEqual(worker.threadId, author.threadId)
  assert.equal(before.length, 0)
  for (const id of [author.threadId, worker.threadId, author.threadId]) assert.equal(await hook(id), undefined)
  assert.equal(bind.mock.callCount(), 2)
  const injected = calls.filter(call => call.method === 'thread/inject_items')
  assert.equal(injected.length, 2)
  assert.deepEqual(injected.map(c => c.params.threadId), [author.threadId, worker.threadId])
  for (const { params } of injected) assert.match(params.items[0].content[0].text, /munni-terminal/)
  const launches = calls.filter(call => call.method === 'thread/start')
  assert.equal(launches[1].params.config.model_reasoning_effort, 'high')
  assert.equal(launches[1].params.model, 'gpt-6.3-astra')
  for (const [runtime, terminal, task] of [[author, main, f.task], [worker, pane, child]]) {
    const { env } = runtime
    assert.equal(env.MUNNI_SESSION_ID, terminal.sessionId)
    assert.equal(env.MUNNI_PANE_ID, terminal.paneId)
    assert.equal(env.MUNNI_TAB_ID, terminal.tabId)
    assert.equal(env.MUNNI_TASK_ID, task.id)
    identity(env)
    const cli = require('node:util').promisify(require('node:child_process').execFile)
    const { stdout } = await cli(join(__dirname, '../bin/munni'), ['pane', 'current', '--json'])
    const live = JSON.parse(stdout)
    assert.equal(live.sessionId, terminal.sessionId)
    assert.equal(live.taskId, task.id)
  }
  identity({ ...worker.env, CODEX_THREAD_ID: author.threadId })
  await assert.rejects(currentPane(), /match/)
  identity({ ...worker.env, MUNNI_CODEX_GROUP: 'wrong' })
  await assert.rejects(currentPane(), /match/)
  await assert.rejects(request('pane.current', { sessionId: pane.sessionId }), /different terminals/)
  identity(group)
  await hook(worker.threadId, 'PermissionRequest')
  assert.equal(signals.mock.calls[0].arguments[0].sessionId, pane.sessionId)
  await worker.close()
  await hook(worker.threadId, 'Stop')
  assert.equal(signals.mock.callCount(), 1)
  assert.equal(await lookup(worker.threadId), null)
  assert.equal((await lookup(author.threadId)).taskId, f.task.id)
  identity(author.env)
  await request('task.detach', { taskId: f.task.id, sessionId: main.sessionId })
  assert.equal((await currentPane()).taskId, null)
})

test('u-resume: resolve one writer, preserve author across fork and rejoin the surviving worker group', { timeout: 12000 }, async t => {
  const { chooseThread, codexOptions } = require('../dist/runtime/cli/codex')
  const { ServerClient } = require('../dist/runtime/main/server-client')
  const f = await codexTerminals(t)
  const { main, author, lookup, launch, tab, calls } = f
  const empty = await tab()
  const resume = { mode: 'resume', threadId: author.threadId }
  await assert.rejects(launch(empty, resume), new RegExp(main.sessionId))
  assert.equal(calls.filter(c => c.method === 'thread/resume').length, 0)
  const fork = await launch(empty, { ...resume, mode: 'fork' })
  assert.notEqual(fork.threadId, author.threadId)
  assert.notEqual(fork.member.groupId, author.member.groupId)
  assert.equal((await lookup(fork.threadId)).taskId, null)
  assert.equal(calls.some(c => c.method === 'thread/inject_items' && c.params.threadId === fork.threadId), false)
  assert.equal((await lookup(author.threadId)).taskId, f.task.id)
  const named = async () => ({ data: [author, fork].map(item => ({ id: item.threadId, name: 'same' })) })
  const count = calls.length
  assert.equal(await chooseThread(codexOptions(['resume', 'same']), named, async () => undefined), undefined)
  assert.equal(await chooseThread(codexOptions(['fork', 'same']), named, async () => 1), fork.threadId)
  assert.equal(await chooseThread(codexOptions(['resume', '--last']), async () => ({ data: (await named()).data.slice(0, 1) })), author.threadId)
  assert.equal(calls.length, count)
  const worker = await (await f.worker()).start()
  await author.close()
  const restored = await launch(await tab(), resume)
  assert.equal(restored.remote, worker.remote)
  assert.equal(restored.threadId, author.threadId)
  assert.equal((await lookup(restored.threadId)).taskId, f.task.id)
  assert.equal(calls.filter(c => c.method === 'thread/resume').length, 1)
  assert.equal(calls.some(c => c.method === 'turn/start'), false)
  const messages = calls.filter(c => c.method === 'thread/inject_items' && c.params.threadId === author.threadId)
  assert.equal(messages.length, 2)
  assert.match(messages[1].params.items[0].content[0].text, /Munni restored Task/)
  assert.doesNotMatch(messages[1].params.items[0].content[0].text, /munni-terminal/)
  const desktop = new ServerClient(() => {}, () => {})
  try {
    await desktop.connect(false)
    await desktop.request('session.write', { sessionId: restored.member.sessionId, data: 'explain /resume and /new-file\r' })
    assert.ok(await lookup(restored.threadId))
    await desktop.request('session.write', { sessionId: restored.member.sessionId, data: '/res' })
    await desktop.request('session.write', { sessionId: restored.member.sessionId, data: 'ume\r' })
  } finally {
    desktop.dispose()
  }
  assert.equal(await lookup(restored.threadId), null)
  assert.ok(await lookup(worker.threadId))
  await restored.close()
  await worker.close()
  const reopened = await launch(await tab(), resume)
  assert.notEqual(reopened.env.MUNNI_CODEX_GROUP, author.env.MUNNI_CODEX_GROUP)
  f.identity({ MUNNI_CODEX_GROUP: author.env.MUNNI_CODEX_GROUP })
  const countBefore = f.signals.mock.callCount()
  await f.hook(reopened.threadId, 'Stop')
  assert.equal(f.signals.mock.callCount(), countBefore)
  f.identity({ MUNNI_CODEX_GROUP: reopened.env.MUNNI_CODEX_GROUP })
  await f.hook(reopened.threadId, 'Stop')
  assert.equal(f.signals.mock.callCount(), countBefore + 1)
})
