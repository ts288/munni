const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { SessionManager } = require('../dist/runtime/server/session-manager')

const bin = join(__dirname, '../bin')
const wrapper = join(bin, 'codex')
const pane = { sessionId: 'session-a', paneId: 'pane-a', tabId: 'tab-a', taskId: null }

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'munni shell ')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cli = join(home, 'node version', 'bin')
  mkdirSync(cli, { recursive: true })
  writeFileSync(join(cli, 'codex'), '#!/bin/sh\nprintf "%s\\0" "$@"\nexit 42\n', { mode: 0o700 })
  const env = { HOME: home, PATH: bin + ':' + cli + ':/usr/bin:/bin',
    MUNNI_SESSION_ID: pane.sessionId, MUNNI_PANE_ID: pane.paneId, TERM_PROGRAM: 'munni' }
  function run(args, overrides) {
    const result = spawnSync(wrapper, args, { encoding: 'utf8', env: { ...env, ...overrides }, timeout: 2000 })
    assert.equal(result.status, 42, result.error?.message ?? result.stderr)
    return result.stdout.split('\0').slice(0, -1)
  }
  return { home, cli, env, run }
}

test('Munni launches interactive Codex locally and keeps every original argument', t => {
  const { run } = fixture(t)
  for (const args of [[], ['resume', '--last'], ['fork', 'thread'], ['--model', 'review', 'resume'],
    ['-c', 'foo="exec"', '테스트 $(echo no)'], ['--no-alt-screen'], ['--', 'exec']]) {
    assert.deepEqual(run(args), ['--no-daemon', ...args])
  }
})

test('Codex automation, remote clients, explicit flags and shells outside Munni pass through', t => {
  const { run } = fixture(t)
  for (const args of [['exec', 'x'], ['e', 'x'], ['app-server', '--stdio'], ['--config', 'a=b', 'app-server'],
    ['review'], ['--disable', 'hooks', 'exec'], ['--remote=unix://'], ['resume', '--remote', 'ws://localhost'],
    ['plugin', 'list'], ['git-credential'], ['tcp-tunnel'], ['execpolicy'], ['responses-api-proxy'],
    ['--no-daemon', 'fork'], ['resume', '--no-daemon'], ['agents'], ['queue'], ['--help'], ['--version']]) {
    assert.deepEqual(run(args), args)
  }
  for (const key of ['MUNNI_SESSION_ID', 'MUNNI_PANE_ID', 'TERM_PROGRAM']) {
    assert.deepEqual(run(['resume'], { [key]: undefined }), ['resume'])
  }
})

test('Codex resolves the installed executable past duplicate paths and symlinks, or exits 127', t => {
  const { home, cli, env, run } = fixture(t)
  symlinkSync(wrapper, join(home, 'codex'))
  const PATH = [home, bin, bin].join(':')
  assert.deepEqual(run(['fork'], { PATH: PATH + ':' + cli }), ['--no-daemon', 'fork'])
  const missing = spawnSync(wrapper, [], { env: { ...env, PATH }, timeout: 2000, encoding: 'utf8' })
  assert.equal(missing.status, 127)
  assert.match(missing.stderr, /codex/i)
})

for (const name of ['zsh', 'bash']) {
  const shell = '/bin/' + name
  test(name + ' preserves login files and finds Munni after a version manager changes PATH', {
    skip: !existsSync(shell), timeout: 10000,
  }, async t => {
    const { home, cli } = fixture(t)
    const original = { SHELL: process.env.SHELL, HOME: process.env.HOME, PATH: process.env.PATH, ZDOTDIR: process.env.ZDOTDIR,
      MUNNI_CODEX_MANAGED: process.env.MUNNI_CODEX_MANAGED }
    const dot = join(home, 'my config')
    mkdirSync(dot)
    Object.assign(process.env, { SHELL: shell, HOME: home, PATH: '/usr/bin:/bin', ZDOTDIR: dot, MUNNI_CODEX_MANAGED: '0' })
    t.after(() => {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    const init = 'export PATH="$HOME/node version/bin:/usr/bin:/bin"\nPS1=ready-shell\n'
    writeFileSync(join(dot, '.zshenv'), 'echo env >> "$HOME/startup"\n')
    writeFileSync(join(dot, '.zprofile'), 'echo profile >> "$HOME/startup"\n')
    writeFileSync(join(dot, '.zshrc'), 'echo rc >> "$HOME/startup"\n' + init)
    writeFileSync(join(dot, '.zlogin'), 'echo login >> "$HOME/startup"\n')
    writeFileSync(join(home, '.bash_profile'), init)
    writeFileSync(join(cli, 'codex'), '#!/bin/sh\nprintf "%s\\n" "$@" "$MUNNI_SESSION_ID" "$ZDOTDIR" > "$HOME/result"\n')
    const sessions = new SessionManager(() => {})
    sessions.create(pane, () => {}, home)
    t.after(() => sessions.stop())
    async function until(predicate) {
      for (let i = 0; i < 150; i++) {
        if (predicate()) return
        await delay(25)
      }
      assert.fail('The isolated login shell did not run the command')
    }
    await until(() => sessions.read(pane.sessionId).includes('ready-shell'))
    sessions.write(pane.sessionId, 'codex resume --last\r')
    await until(() => existsSync(join(home, 'result')) && readFileSync(join(home, 'result'), 'utf8').length)
    assert.equal(readFileSync(join(home, 'result'), 'utf8'), '--no-daemon\nresume\n--last\nsession-a\n' + dot + '\n')
    if (name === 'zsh') assert.equal(readFileSync(join(home, 'startup'), 'utf8'), 'env\nprofile\nrc\nlogin\n')
  })
}
test('u-launch: opted-in launch preserves the selected CLI and delivers only one initial prompt', async t => {
  const { createServer } = require('node:net')
  const { execFile } = require('node:child_process')
  const { once } = require('node:events')
  const { dirname } = require('node:path')
  const { promisify } = require('node:util')
  const { readMessages, sendMessage } = require('../dist/runtime/runtime/socket')
  const { codexThreadParams } = require('../dist/runtime/server/service')
  const { home, cli, env } = fixture(t)
  const runtime = mkdtempSync('/tmp/launch-')
  const server = createServer()
  server.listen(join(runtime, 'terminal.sock'))
  await once(server, 'listening')
  t.after(() => { server.close(); rmSync(runtime, { recursive: true, force: true }) })
  const launches = []
  const id = '0191fa3b-9120-7f23-849e-5c9be24a3000'
  const fork = '0191fa3b-9120-7f23-849e-5c9be24a3001'
  const remote = 'unix://' + runtime + '/rpc'
  let drop = false
  server.on('connection', socket => {
    readMessages(socket, ({ id: call, method, params }) => {
      if (method === 'server.info') return sendMessage(socket, { id: call, ok: true, result: { protocolVersion: require('../dist/runtime/shared/protocol').protocolVersion } })
      assert.equal(method, 'codex.launch')
      launches.push(params)
      if (drop) return socket.destroy()
      sendMessage(socket, { id: call, ok: true, result: { remote, threadId: params.mode === 'fork' ? fork : id } })
    })
  })
  symlinkSync(wrapper, join(home, 'codex'))
  env.PATH = [home, bin, bin, cli, dirname(process.execPath), '/usr/bin', '/bin'].join(':')
  Object.assign(env, { MUNNI_CODEX_LAUNCH: 'test', MUNNI_CLI: join(bin, 'munni'), MUNNI_RUNTIME_DIR: runtime })
  writeFileSync(join(cli, 'codex'), [
    '#!/bin/sh', 'if [ "$1" = --version ]; then echo "codex-cli $VERSION"; exit 0; fi',
    'test -z "$MUNNI_CODEX_LAUNCH" || exit 2', 'printf "%s\\0" "$@"', 'echo run >> "$HOME/tuis"',
  ].join('\n'))
  async function run(args, overrides) {
    const result = await promisify(execFile)(wrapper, args, {
      cwd: home, env: { ...env, VERSION: '0.180.0', ...overrides }, timeout: 5000,
    })
    return result.stdout.split('\0').slice(0, -1)
  }
  const prompt = '한글 "quote" $(touch NO) \n$PATH'
  assert.deepEqual(await run(['-m', 'test', '-C', 'node version', '-a', 'on-request', '--sandbox=workspace-write',
    '--add-dir', cli, '-c', 'model_reasoning_effort="high"', prompt], { CODEX_HOME: 'config' }), ['--remote', remote, 'resume', id, '--', prompt])
  assert.equal(launches[0].executable, join(cli, 'codex'))
  assert.equal(launches[0].path, env.PATH)
  assert.equal(launches[0].codexHome, join(home, 'config'))
  assert.equal(launches[0].purpose, 'direct')
  assert.equal(launches[0].cwd, join(home, 'node version'))
  assert.equal(JSON.stringify(launches).includes('touch NO'), false)
  assert.equal(existsSync(join(home, 'NO')), false)
  const params = codexThreadParams(launches[0], pane.tabId)
  assert.equal(params.config.model_reasoning_effort, 'high')
  assert.equal(params.approvalPolicy, 'on-request')
  assert.equal(params.model, 'test')
  assert.deepEqual(params.runtimeWorkspaceRoots, [launches[0].cwd, cli])
  assert.deepEqual(await run(['resume', id]), ['--remote', remote, 'resume', id])
  assert.deepEqual(await run(['fork', id]), ['--remote', remote, 'resume', fork])
  assert.deepEqual(await run([], { MUNNI_CODEX_PURPOSE: 'quick' }), ['--remote', remote, 'resume', id])
  assert.equal(launches.at(-1).purpose, 'quick')
  for (const args of [['exec', 'x'], ['--remote', 'unix:///user'], ['--no-daemon'], ['--cloud'], ['-h']])
    assert.deepEqual(await run(args), args)
  assert.deepEqual(await run(['hello'], { TERM_PROGRAM: 'external' }), ['hello'])
  assert.deepEqual(await run(['--future']), ['--no-daemon', '--future'])
  assert.deepEqual(await run(['resume', id], { VERSION: '0.179.0' }), ['--no-daemon', 'resume', id])
  assert.deepEqual(launches.map(l => l.mode), ['start', 'resume', 'fork', 'start'])
  const before = readFileSync(join(home, 'tuis'), 'utf8')
  drop = true
  await assert.rejects(run([prompt]), /Could not confirm/)
  assert.equal(launches.length, 5)
  assert.equal(readFileSync(join(home, 'tuis'), 'utf8'), before)
})
