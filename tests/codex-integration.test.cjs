const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { CodexIntegration } = require('../dist/runtime/main/codex-integration')

const expected = 'prefix_rule(pattern=["munni"], decision="allow")\n'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'munni-codex-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'custom-codex')
  const rules = join(home, 'rules')
  const file = join(rules, 'munni-all.rules')
  mkdirSync(home)
  const start = (confirm = () => assert.fail('Unexpected prompt')) => {
    const integration = new CodexIntegration(join(root, 'profile'), confirm, home)
    integration.offerOnStartup()
    return integration
  }
  return { root, home, rules, file, start }
}

test('only explicit consent enables all munni commands, subsequent launches respect manual removal', t => {
  const { file, start } = setup(t)
  const app = start(() => {
    assert.equal(existsSync(file), false)
    return true
  })
  assert.deepEqual(app.status(), { enabled: true })
  assert.equal(readFileSync(file, 'utf8'), expected)
  const original = statSync(file)
  assert.equal(original.mode & 0o777, 0o600)
  assert.deepEqual(start().setEnabled(true), { enabled: true })
  assert.equal(statSync(file).mtimeMs, original.mtimeMs)
  rmSync(file)
  assert.deepEqual(start().status(), { enabled: false })
  assert.equal(existsSync(file), false)
})

test('later persists across launches and Settings requires consent to enable but can revoke immediately', t => {
  const { file, rules, start } = setup(t)
  start(() => false)
  assert.equal(existsSync(rules), false)
  assert.deepEqual(start().status(), { enabled: false })
  let prompts = 0
  const app = start(() => ++prompts === 2)
  assert.throws(() => app.setEnabled('true'), /Invalid/)
  assert.deepEqual(app.setEnabled(true), { enabled: false })
  assert.equal(existsSync(file), false)
  assert.deepEqual(app.setEnabled(true), { enabled: true })
  assert.deepEqual(app.setEnabled(false), { enabled: false })
  assert.equal(existsSync(file), false)
  assert.equal(prompts, 2)
  assert.deepEqual(start().status(), { enabled: false })
})

test('CLI and desktop recognize the same grant and preserve unrelated rules', t => {
  const { root, home, rules, file, start } = setup(t)
  const cli = (...args) => spawnSync(process.execPath, [join(__dirname, '../scripts/install-cli.cjs'), ...args], {
    env: { ...process.env, HOME: root, CODEX_HOME: home }, encoding: 'utf8',
  })
  const installed = cli('--codex-all')
  assert.equal(installed.status, 0, installed.stderr)
  assert.equal(readFileSync(file, 'utf8'), expected)
  const panes = cli('--codex-panes')
  assert.equal(panes.status, 0, panes.stderr)
  const other = join(rules, 'munni-panes.rules')
  const saved = readFileSync(other, 'utf8')
  const app = start()
  assert.deepEqual(app.status(), { enabled: true })
  app.setEnabled(false)
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(other, 'utf8'), saved)
  assert.deepEqual(start().status(), { enabled: false })
  start(() => true).setEnabled(true)
  assert.equal(cli('--codex-all').status, 0)
})

test('a custom or replaced file and symbolic links are never overwritten or revoked', t => {
  const { root, rules, file, start } = setup(t)
  const custom = expected + '# user changes\n'
  mkdirSync(rules)
  writeFileSync(file, custom)
  const app = start()
  function protectedFile() {
    assert.ok(app.status().error)
    assert.throws(() => app.setEnabled(true))
    assert.throws(() => app.setEnabled(false))
  }
  protectedFile()
  assert.equal(readFileSync(file, 'utf8'), custom)
  rmSync(file)
  const target = join(root, 'other.rules')
  writeFileSync(target, expected)
  symlinkSync(target, file)
  protectedFile()
  assert.equal(readFileSync(target, 'utf8'), expected)
  rmSync(file)
  rmSync(rules, { recursive: true })
  symlinkSync(root, rules)
  protectedFile()
  assert.equal(existsSync(join(root, 'munni-all.rules')), false)
})

test('a file created during the native prompt wins and can be handled later in Settings', t => {
  const { rules, file, start } = setup(t)
  assert.throws(() => start(() => {
    mkdirSync(rules)
    writeFileSync(file, 'custom rule')
    return true
  }))
  assert.equal(readFileSync(file, 'utf8'), 'custom rule')
  assert.ok(start().status().error)
})

test('without Codex the prompt waits until a later launch detects it', t => {
  const { home, start } = setup(t)
  rmSync(home, { recursive: true })
  const path = process.env.PATH
  t.after(() => { process.env.PATH = path })
  process.env.PATH = ''
  start()
  assert.equal(existsSync(home), false)
  mkdirSync(home)
  assert.equal(start(() => true).status().enabled, true)
})
