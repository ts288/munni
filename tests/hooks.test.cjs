const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync, existsSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'munni-hooks-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const command = (...args) => spawnSync(process.execPath, [join(__dirname, '../scripts/agent-hooks.cjs'), ...args], {
    env: { ...process.env, HOME: dir, CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir }, encoding: 'utf8',
  })
  return { command, codex: join(dir, 'hooks.json'), claude: join(dir, 'settings.json') }
}

test('hooks recognize a fixed app CLI only when explicitly linked', { skip: process.platform !== 'darwin' }, t => {
  const { command, codex } = setup(t)
  const home = join(codex, '..')
  const cli = join(home, '.local/bin/munni')
  mkdirSync(join(home, '.local/bin'), { recursive: true })
  const hook = { type: 'command', command:
    'if [ -n "$MUNNI_SESSION_ID" ] && [ -n "$MUNNI_PANE_ID" ]; then exec \'' + cli + '\' pane hook codex; fi' }
  writeFileSync(codex, JSON.stringify({ hooks: { Stop: [{ hooks: [hook] }] } }))
  symlinkSync('/unrelated/bin/munni', cli)
  assert.match(command('check', 'codex').stdout, /0\/4/)
  rmSync(cli)
  symlinkSync('/Applications/Munni.app/Contents/Resources/app/bin/munni', cli)
  assert.match(command('check', 'codex').stdout, /1\/4/)
  assert.equal(command('remove', 'codex').status, 0)
  assert.deepEqual(JSON.parse(readFileSync(codex)), {})
})

test('skill setup replaces only the legacy link from this checkout with guarded Codex hooks', t => {
  const home = mkdtempSync(join(tmpdir(), 'munni-skill-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const global = join(home, '.agents/skills')
  const target = join(global, 'munni-terminal')
  const codex = join(home, '.codex')
  const install = () => spawnSync(process.execPath, [join(__dirname, '../scripts/install-skill.cjs')], {
    env: { ...process.env, HOME: home, CODEX_HOME: codex, CLAUDE_CONFIG_DIR: join(home, '.claude') },
    encoding: 'utf8',
  })
  mkdirSync(global, { recursive: true })
  symlinkSync(join(__dirname, '../skills/munni-terminal'), target)
  assert.equal(install().status, 0)
  assert.equal(install().status, 0)
  assert.equal(existsSync(target), false)
  assert.equal(existsSync(join(global, 'munni-work-tracking')), false)
  assert.equal(existsSync(join(home, '.claude/settings.json')), false)
  const hooks = JSON.parse(readFileSync(join(codex, 'hooks.json'))).hooks
  assert.equal(hooks.SessionStart.length, 1)
  assert.equal(hooks.UserPromptSubmit, undefined)
  symlinkSync(codex, target)
  assert.equal(install().status, 0)
  assert.equal(readlinkSync(target), codex)
  rmSync(target)
  mkdirSync(target)
  writeFileSync(join(target, 'SKILL.md'), 'custom')
  assert.equal(install().status, 0)
  assert.equal(readFileSync(join(target, 'SKILL.md'), 'utf8'), 'custom')
})

test('hook installation preserves existing hooks, can be repeated and runs only in munni', t => {
  const { command, codex, claude } = setup(t)
  const other = { matcher: 'startup', hooks: [{ type: 'command', command: 'echo other' }] }
  const config = { hooks: { SessionStart: [other], Stop: [other] }, theme: 'dark' }
  for (const file of [codex, claude]) writeFileSync(file, JSON.stringify(config))
  assert.equal(command('check').status, 0)
  assert.equal(readFileSync(codex, 'utf8'), JSON.stringify(config))
  assert.equal(command('install').status, 0)
  assert.equal(command('install').status, 0)
  for (const [provider, file] of Object.entries({ codex, claude })) {
    const registered = JSON.parse(readFileSync(file, 'utf8')).hooks
    assert.deepEqual(registered.Stop[0], other)
    assert.equal(registered.Stop.length, 2)
    assert.equal(registered.UserPromptSubmit?.length, provider === 'claude' ? 1 : undefined)
    for (const event of ['PermissionRequest', 'Interrupt']) assert.equal(registered[event].length, 1)
    if (provider === 'claude') assert.equal(registered.PreToolUse[0].matcher, '^AskUserQuestion$')
    else assert.equal(registered.PreToolUse, undefined)
    const groups = registered.SessionStart
    assert.equal(groups.length, 2)
    assert.deepEqual(groups[0], other)
    const hook = groups[1].hooks[0].command
    assert.ok(hook.includes('pane hook ' + provider))
    const run = env => spawnSync('/bin/sh', ['-c', hook], { env, input: '{', encoding: 'utf8' })
    for (const env of [{}, { MUNNI_SESSION_ID: 's' }, { MUNNI_PANE_ID: 'p' }]) {
      const result = run(env)
      assert.equal(result.status, 0)
      assert.equal(result.stdout, '')
      assert.equal(result.stderr, '')
    }
    const result = run({ PATH: process.env.PATH, MUNNI_SESSION_ID: 's', MUNNI_PANE_ID: 'p' })
    assert.equal(result.status, 0)
    assert.match(JSON.parse(result.stdout).systemMessage, /could not link/)
  }
  assert.equal(command('remove').status, 0)
  for (const file of [codex, claude]) assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), config)
})

test('hook installation validates all files before writing and respects provider selection', t => {
  const { command, codex, claude } = setup(t)
  for (const invalid of ['{', '{"hooks":{"SessionStart":42}}', '{"hooks":{"Stop":null}}', 'null']) {
    writeFileSync(claude, invalid)
    assert.notEqual(command('install').status, 0)
    assert.equal(existsSync(codex), false)
    assert.equal(readFileSync(claude, 'utf8'), invalid)
  }
  assert.equal(command('install', 'codex').status, 0)
  const original = readFileSync(codex, 'utf8')
  rmSync(claude)
  symlinkSync(codex, claude)
  assert.notEqual(command('install', 'claude').status, 0)
  assert.equal(readFileSync(codex, 'utf8'), original)
})

test('Codex hook upgrade removes only the old Munni command from mixed submit hooks', t => {
  const { command, codex } = setup(t)
  assert.equal(command('install', 'codex').status, 0)
  const config = JSON.parse(readFileSync(codex))
  const other = { type: 'command', command: 'echo other' }
  config.hooks.UserPromptSubmit = [{ hooks: [other, config.hooks.Stop[0].hooks[0]] }, config.hooks.Stop[0]]
  writeFileSync(codex, JSON.stringify(config))
  assert.match(command('check', 'codex').stderr, /Legacy/)
  assert.equal(command('install', 'codex').status, 0)
  assert.deepEqual(JSON.parse(readFileSync(codex)).hooks.UserPromptSubmit, [{ hooks: [other] }])
  assert.match(command('check', 'codex').stdout, /4\/4/)
})

test('t-agent: both verified workflows explain immediate, per-commit registration', () => {
  const { skillCatalog } = require('../dist/runtime/cli/skills')
  const { claudeTrackingContext } = require('../dist/runtime/cli/requests')
  for (const hook of [skillCatalog, claudeTrackingContext]) {
    const text = hook('ticket')
    assert.match(text,/munni commit register --request/)
    assert.match(text,/--sha/)
    assert.doesNotMatch(text,/--task/)
  }
})

test('verified Codex and Claude sessions receive the HTML acceptance check even without a Tree', () => {
  const { skillCatalog } = require('../dist/runtime/cli/skills')
  const { claudeTrackingContext } = require('../dist/runtime/cli/requests')
  for (const text of [skillCatalog(), claudeTrackingContext('ticket')]) {
    const acceptance = text.slice(text.indexOf('HTML mockup'))
    assert.match(acceptance, /running .*?data/i)
    assert.match(acceptance, /interactions/i)
    assert.match(acceptance, /review/i)
  }
})

test('a running local package keeps its matching hook CLI while the checkout is rebuilt', t => {
  const { copyFileSync, realpathSync } = require('node:fs')
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'munni-cli-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const packageRoot = join(dir, 'out', 'Munni-' + process.platform + '-' + process.arch,
    process.platform === 'darwin' ? 'Munni.app/Contents/Resources/app' : 'resources/app')
  const bin = join(dir, 'bin/munni')
  mkdirSync(join(dir, 'bin'))
  copyFileSync(join(__dirname, '../bin/munni'), bin)
  for (const root of [dir, packageRoot]) {
    mkdirSync(join(root, 'dist/runtime/cli'), { recursive: true })
    writeFileSync(join(root, 'dist/runtime/cli/index.js'), "console.log(" + JSON.stringify(root) + ")")
  }
  const run = (cli, command = 'hook') => spawnSync(process.execPath, [bin, 'pane', command, 'codex'], {
    env: { ...process.env, MUNNI_CLI: cli }, encoding: 'utf8',
  }).stdout.trim()
  assert.equal(run(join(packageRoot, 'bin/munni')), packageRoot)
  assert.equal(run(join(packageRoot, 'bin/munni'), 'current'), dir)
  assert.equal(run('/untrusted/bin/munni'), dir)
  assert.equal(run(bin), dir)
})
test('u-binding: upgrade a legacy Codex installation without replacing user or Claude hooks', t => {
  const { command, codex, claude } = setup(t)
  const bin = join(__dirname, '../bin/munni').replaceAll("'", "'\\''")
  const old = { type: 'command', timeout: 5,
    command: 'if [ -n "$MUNNI_SESSION_ID" ] && [ -n "$MUNNI_PANE_ID" ]; then exec \'' + bin + '\' pane hook codex; fi' }
  const user = { type: 'command', command: 'echo keep' }
  writeFileSync(codex, JSON.stringify({ hooks: { SessionStart: [{ hooks: [old, user] }], UserPromptSubmit: [{ hooks: [user, old] }] } }))
  writeFileSync(claude, '{}')
  for (let i = 0; i < 2; i++) assert.equal(command('install', 'codex').status, 0)
  const hooks = JSON.parse(readFileSync(codex)).hooks
  assert.deepEqual(hooks.UserPromptSubmit, [{ hooks: [user] }])
  assert.equal(hooks.SessionStart.length, 1)
  const [managed, other] = hooks.SessionStart[0].hooks
  assert.match(managed.command, /MUNNI_CODEX_GROUP/)
  assert.deepEqual(other, user)
  const run = env => spawnSync('/bin/sh', ['-c', managed.command], {
    env: { PATH: process.env.PATH, ...env }, input: '{', encoding: 'utf8',
  })
  assert.equal(run({}).stdout, '')
  assert.equal(run({ MUNNI_SESSION_ID: 's' }).stdout, '')
  for (const env of [{ MUNNI_SESSION_ID: 's', MUNNI_PANE_ID: 'p' }, { MUNNI_CODEX_GROUP: 'test-group' }])
    assert.match(JSON.parse(run(env).stdout).systemMessage, /could not link/)
  assert.equal(command('remove', 'codex').status, 0)
  assert.deepEqual(JSON.parse(readFileSync(codex)).hooks, {
    SessionStart: [{ hooks: [user] }], UserPromptSubmit: [{ hooks: [user] }],
  })
  assert.equal(readFileSync(claude, 'utf8'), '{}')
})
