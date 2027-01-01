const test = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { once } = require('node:events')
const { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } = require('node:fs')
const { basename, dirname, join } = require('node:path')
const { setImmediate: flush, setTimeout: delay } = require('node:timers/promises')
const processes = require('node:child_process')
const paths = require('../dist/runtime/runtime/paths')
const { CodexLive } = require('../dist/runtime/runtime/codex-live')
const { CodexRuntime } = require('../dist/runtime/server/codex-runtime')

function fixture(t, daemon) {
  const dir = mkdtempSync('/tmp/munni-codex-')
  const previous = process.env.MUNNI_RUNTIME_DIR
  process.env.MUNNI_RUNTIME_DIR = dir
  t.after(() => {
    if (previous === undefined) delete process.env.MUNNI_RUNTIME_DIR
    else process.env.MUNNI_RUNTIME_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })
  const executable = join(__dirname, 'helpers/codex-app-server.cjs')
  const launch = mode => ({
    executable, cwd: dir,
    env: { PATH: process.env.PATH, MOCK_CODEX_MODE: mode, MUNNI_SESSION_ID: 'main', CODEX_THREAD_ID: 'old' },
  })
  const children = []
  const spawn = processes.spawn
  t.mock.method(processes, 'spawn', (file, args, options) => {
    assert.equal(file, executable)
    assert.equal(options.env.MUNNI_SESSION_ID, undefined)
    assert.equal(options.env.CODEX_THREAD_ID, undefined)
    assert.equal(options.cwd, dir)
    const path = args[2].slice('unix://'.length)
    const target = daemon ? daemon.target(path) : path
    const child = spawn(file, [...args.slice(0, 2), 'unix://' + target], options)
    children.push({ child, path, target, closed: once(child, 'close') })
    return child
  })
  const running = () => children.filter(({ child }) => child.signalCode === null && child.exitCode === null)
  return { dir, launch, children, running }
}

// Reproduce 0.180.0's two paths in a private test root. Never put test
// listeners or lock files in the real CLI's per-user directory.
function isolatedDaemon(t) {
  const root = mkdtempSync('/tmp/m-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'codex-daemon-' + process.getuid())
  mkdirSync(dir, { mode: 0o700 })
  t.mock.method(require('node:fs'), 'realpathSync', (name, ...args) =>
    name === '/tmp' ? root : realpathSync(name, ...args))
  return {
    dir,
    target(path) {
      const canonical = join(realpathSync(dirname(path)), basename(path))
      return join(dir, createHash('sha256').update(canonical).digest('hex'))
    },
  }
}

async function publish({ path, target, child }, destination = target) {
  const deadline = Date.now() + 3000
  while (!existsSync(target) && child.exitCode === null && child.signalCode === null && Date.now() < deadline) await delay(5)
  chmodSync(target, 0o600)
  writeFileSync(target + '.lock', '', { flag: 'wx', mode: 0o600 })
  symlinkSync(destination, path)
}

test('u-owner: the terminal server outlives the GUI and shares a process until the last worker leaves',
  { timeout: 10_000 }, async t => {
    const { dir, launch, children, running } = fixture(t)
    const { createTerminalServer } = require('../dist/runtime/server/service')
    const { ServerClient } = require('../dist/runtime/main/server-client')
    const { QuickChat } = require('../dist/runtime/server/quick-chat')
    // Older servers prewarm a separate history process when listening.
    t.mock.method(QuickChat.prototype, 'start', () => {})
    const { codex, server, shutdown } = createTerminalServer(dir)
    const gui = new ServerClient(() => {}, () => {})
    t.after(async () => { gui.dispose(); shutdown(); await codex.stop() })

    server.listen(paths.runtimePaths().socket)
    await once(server, 'listening')
    const connection = once(server, 'connection')
    await gui.connect(false)
    assert.equal(gui.status.status, 'connected')
    const [viewer] = await connection
    const disconnected = once(viewer, 'close')
    await assert.doesNotReject(gui.request('layout.snapshot', { watch: true }))
    assert.equal(children.length, 0)

    const a = codex.start('main-a', launch())
    const b = codex.start('main-b', launch())
    codex.bindTask(a, 'plan-a')
    codex.bindTask(b, 'plan-b')
    const first = codex.join('first', a)
    const last = codex.join('last', a)
    const threads = [b, first, last].map(session => codex.openThread(session, 'thread/start', {}))
    assert.equal(children.length, 2)
    assert.notEqual(a.groupId, b.groupId)
    gui.dispose()
    await codex.release(a)
    await assert.rejects(a.ready)
    await disconnected
    await Promise.all(threads)
    assert.equal(await first.ready, await last.ready)
    assert.notEqual(await first.ready, await b.ready)
    assert.equal(new Set([b.threadId, first.threadId, last.threadId]).size, 3)
    assert.equal(codex.task(first), 'plan-a')
    assert.throws(() => codex.bindTask(first, 'plan-b'))
    assert.equal(running().length, 2)
    for (const { path } of children) {
      assert(lstatSync(path).isSocket())
      assert.equal(lstatSync(dirname(path)).mode & 0o777, 0o700)
    }

    const events = []
    for (const session of [first, last, b]) codex.subscribe(session, event => events.push([session.sessionId, event]))
    const unwatch = codex.subscribe(first, () => assert.fail('closed view'))
    unwatch()
    const one = await codex.request(first, 'turn/start', {})
    await codex.release(first)
    const two = await codex.request(last, 'turn/start', {})
    assert.equal(one.pid, children[0].child.pid)
    assert.equal(two.pid, one.pid)
    assert.deepEqual(events, [first, last].map(s => [s.sessionId, {
      method: 'turn/started', params: { threadId: s.threadId },
    }]))
    assert.throws(() => codex.request(last, 'turn/start', { threadId: b.threadId }))
    const before = await codex.request(b, 'thread/read', {})
    await codex.release(last)
    assert.equal(running().length, 1)
    assert(!existsSync(dirname(children[0].path)))
    assert.equal(codex.owner(last.threadId), undefined)
    children[0].child.emit('close', 0, null)
    await codex.release(last)
    assert.throws(() => codex.join('late', a))
    assert.deepEqual(await codex.request(b, 'thread/read', {}), before)
    assert.equal(children.length, 2)
    shutdown()
    await children[1].closed
    await flush()
    assert(!existsSync(children[1].path))
    assert.equal(running().length, 0)
  })

test('u-owner: closing a subscribed main during worker setup releases only its own thread',
  { timeout: 10_000 }, async t => {
    const { launch, children, running } = fixture(t)
    const codex = new CodexRuntime()
    t.after(() => codex.stop())
    const main = codex.start('main', launch())
    await codex.openThread(main, 'thread/start', {})
    const first = codex.join('worker-1', main)
    const second = codex.join('worker-2', main)
    const workers = [first, second].map(s => codex.openThread(s, 'thread/start', {}))
    await Promise.all([codex.release(main), ...workers])
    assert.equal(codex.owner(main.threadId), undefined)
    assert.equal(codex.owner(second.threadId), second)
    assert.equal((await codex.request(first, 'turn/start', {})).pid, children[0].child.pid)
    assert.equal(children.length, 1)

    const leaving = codex.release(first)
    const replacement = codex.join('worker-1', second)
    await codex.openThread(replacement, 'thread/resume', { threadId: first.threadId })
    await leaving
    await codex.release(first)
    assert.equal(codex.owner(first.threadId), replacement)
    assert.equal((await codex.request(replacement, 'turn/start', {})).pid, children[0].child.pid)
    await codex.release(second)
    const closing = codex.release(replacement)
    assert.throws(() => codex.join('late', main))
    await closing
    assert.equal(running().length, 0)
  })

test('u-start-fail: timeout, occupied socket and late replies never affect another generation',
  { timeout: 12_000 }, async t => {
    const { dir, launch, children, running } = fixture(t)
    const disconnected = []
    const codex = new CodexRuntime({
      timeout: 1500, grace: 100,
      onDisconnect: session => disconnected.push(session),
    })
    t.after(() => codex.stop())
    const other = codex.start('unrelated', launch())
    await codex.openThread(other, 'thread/start', {})
    const baseline = await codex.request(other, 'thread/read', {})
    const occupied = children[0].path
    const collision = t.mock.method(paths, 'reserveCodexSocket', () => occupied)
    assert.throws(() => codex.start('same', launch()), e => e.diagnostic.reason === 'socket-occupied')
    collision.mock.restore()
    assert.equal(children.length, 1)
    assert(lstatSync(occupied).isSocket())

    const failed = codex.start('same', launch('timeout'))
    const waiting = codex.join('worker', failed)
    const timedOut = error => error.diagnostic.reason === 'initialize-timeout'
    await Promise.all([assert.rejects(failed.ready, timedOut), assert.rejects(waiting.ready, timedOut)])
    await children[1].closed
    await flush()
    assert(!existsSync(dirname(children[1].path)))
    assert.equal(running().length, 1)
    assert.deepEqual(disconnected, [failed, waiting])
    const exited = codex.start('same', launch('exit'), failed.groupId)
    await assert.rejects(exited.ready)
    await children[2].closed
    assert.deepEqual(await codex.request(other, 'thread/read', {}), baseline)

    const old = codex.start('same', launch('ignore-term'), failed.groupId)
    await codex.openThread(old, 'thread/start', {})
    const { threadId } = old
    const received = Promise.withResolvers()
    const deliver = Promise.withResolvers()
    const original = CodexLive.prototype.request
    // Delay a real reply after it has reached the transport. Closing the
    // socket alone cannot recall an already resolved RPC.
    const hold = t.mock.method(CodexLive.prototype, 'request', async function (method, ...args) {
      const result = await original.call(this, method, ...args)
      if (method === 'thread/read') {
        received.resolve()
        await deliver.promise
      }
      return result
    })
    const late = codex.request(old, 'thread/read', {})
    await received.promise
    hold.mock.restore()
    await assert.rejects(codex.request(old, 'disconnect', {}))
    assert.equal(codex.session('same'), undefined)
    const next = codex.start('same', launch(), old.groupId)
    assert.notEqual(next.generation, old.generation)
    assert.throws(() => codex.join('too-late', old))
    await codex.openThread(next, 'thread/resume', { threadId })
    assert.notEqual(await old.ready, await next.ready)
    deliver.resolve()
    await assert.rejects(late, e => e.diagnostic.reason === 'expired-session')
    await children[3].closed
    await flush()
    assert.equal(children[3].child.signalCode, 'SIGKILL')
    assert(!existsSync(dirname(children[3].path)))
    children[3].child.emit('error', new Error('late failure'))
    await codex.release(old)
    assert.equal(codex.owner(threadId), next)
    assert.equal((await codex.request(next, 'thread/read', {})).pid, children[4].child.pid)
    assert.deepEqual(disconnected, [failed, waiting, exited, old])
    assert.deepEqual(await codex.request(other, 'thread/read', {}), baseline)
    assert.equal(running().length, 2)
    await codex.stop()
    assert.deepEqual(readdirSync(dir), [])
  })

test('u-owner: a verified Codex link stays live for workers and is reclaimed after forced exit',
  { timeout: 8000 }, async t => {
    const daemon = isolatedDaemon(t)
    const { launch, children } = fixture(t, daemon)
    const codex = new CodexRuntime({ grace: 100 })
    t.after(() => codex.stop())
    const main = codex.start('main', launch('ignore-term'))
    const worker = codex.join('worker', main)
    const server = children[0]
    await publish(server)
    assert.equal(await main.ready, 'unix://' + server.path)
    assert.equal(await worker.ready, await main.ready)
    await codex.openThread(worker, 'thread/start', {})
    await codex.release(main)
    assert.equal(readlinkSync(server.path), server.target)
    assert.equal((await codex.request(worker, 'turn/start', {})).pid, server.child.pid)
    await codex.release(worker)
    assert.equal(server.child.signalCode, 'SIGKILL')
    assert(!existsSync(dirname(server.path)))
    assert.deepEqual(readdirSync(daemon.dir), [])
  })

test('u-start-fail: reject a public directory, a preexisting target and a link to another live server',
  { timeout: 8000 }, async t => {
    const daemon = isolatedDaemon(t)
    const { launch, children } = fixture(t, daemon)
    const codex = new CodexRuntime()
    t.after(() => codex.stop())
    const occupied = error => error.diagnostic.reason === 'socket-occupied'
    chmodSync(daemon.dir, 0o755)
    assert.throws(() => codex.start('wrong-mode', launch()), occupied)
    chmodSync(daemon.dir, 0o700)
    const path = paths.reserveCodexSocket()
    const target = daemon.target(path)
    writeFileSync(target, 'untouched')
    const stub = t.mock.method(paths, 'reserveCodexSocket', () => path)
    assert.throws(() => codex.start('preexisting', launch()), occupied)
    stub.mock.restore()
    assert.equal(readFileSync(target, 'utf8'), 'untouched')
    assert.equal(children.length, 0)

    const other = codex.start('other', launch())
    await publish(children[0])
    await codex.openThread(other, 'thread/start', {})
    const wrong = codex.start('wrong', launch())
    await publish(children[1], children[0].target)
    await assert.rejects(wrong.ready, occupied)
    await children[1].closed
    await flush()
    assert.equal(readlinkSync(children[1].path), children[0].target)
    assert.equal((await codex.request(other, 'thread/read', {})).pid, children[0].child.pid)
    await codex.release(other)
    assert(!existsSync(dirname(children[0].path)))
  })

test('u-start-fail: reject a foreign UID on either end of a correctly named link',
  { timeout: 8000 }, async t => {
    const daemon = isolatedDaemon(t)
    const { launch, children } = fixture(t, daemon)
    const codex = new CodexRuntime()
    t.after(() => codex.stop())
    for (const field of ['path', 'target']) {
      const session = codex.start('same', launch())
      const server = children.at(-1)
      const mock = t.mock.method(require('node:fs'), 'lstatSync', (path, ...args) => {
        const stat = lstatSync(path, ...args)
        if (stat && path === server[field]) stat.uid++
        return stat
      })
      await publish(server)
      await assert.rejects(session.ready, error => error.diagnostic.reason === 'socket-occupied')
      await server.closed
      await flush()
      mock.mock.restore()
      assert.equal(readlinkSync(server.path), server.target)
      assert(lstatSync(server.target).isSocket())
    }
  })

test('u-start-fail: preserve replacements instead of running the CLI unlink handler on them',
  { timeout: 8000 }, async t => {
    const daemon = isolatedDaemon(t)
    const { launch, children } = fixture(t, daemon)
    const codex = new CodexRuntime()
    t.after(() => codex.stop())
    for (const item of ['link', 'target', 'lock']) {
      const session = codex.start('same', launch())
      const server = children.at(-1)
      await publish(server)
      await session.ready
      const { path, target, child } = server
      const replaced = item === 'link' ? path : item === 'target' ? target : target + '.lock'
      renameSync(replaced, replaced + '.previous')
      if (item === 'link') symlinkSync(target, path)
      else writeFileSync(replaced, item === 'target' ? 'new file' : '')
      const replacement = lstatSync(replaced)
      await codex.release(session)
      assert.equal(child.signalCode, 'SIGKILL')
      assert.equal(lstatSync(replaced).ino, replacement.ino)
      if (item === 'target') assert.equal(readFileSync(replaced, 'utf8'), 'new file')
    }
  })
