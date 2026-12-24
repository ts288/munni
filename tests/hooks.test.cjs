const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'munni-hooks-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const command = (...args) => spawnSync(process.execPath, [join(__dirname, '../scripts/agent-hooks.cjs'), ...args], {
    env: { ...process.env, CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir }, encoding: 'utf8',
  })
  return { command, codex: join(dir, 'hooks.json'), claude: join(dir, 'settings.json') }
}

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
    for (const event of ['UserPromptSubmit', 'PermissionRequest', 'Interrupt']) assert.equal(registered[event].length, 1)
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
