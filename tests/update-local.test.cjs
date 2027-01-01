const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { updateLocal } = require('../scripts/update-local.cjs')

const mac = { skip: process.platform !== 'darwin' }

function bundle(parent, version, id = 'app.munni.terminal') {
  const app = join(parent, 'Munni.app')
  const bin = join(app, 'Contents/Resources/app/bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(app, 'Contents/Info.plist'),
    '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>' + id + '</string></dict></plist>')
  writeFileSync(join(bin, 'munni'), version, { mode: 0o755 })
  return app
}

function setup(t, id) {
  const applications = mkdtempSync(join(tmpdir(), 'munni-update-'))
  t.after(() => rmSync(applications, { recursive: true, force: true }))
  const app = bundle(applications, 'old', id)
  const cli = join(applications, 'munni')
  symlinkSync(join(app, 'Contents/Resources/app/bin/munni'), cli)
  const opened = []
  const options = { applications, stopped() {}, build: stage => bundle(stage, 'new'), open: path => opened.push(path) }
  return { app, options, opened, version: () => readFileSync(cli, 'utf8') }
}

test('local updates replace the bundle, keep the CLI link and open only the installed app', mac, async t => {
  const { app, options, opened, version } = setup(t)
  writeFileSync(join(app, 'stale'), 'old')
  await updateLocal(options)
  assert.equal(version(), 'new')
  assert.deepEqual(opened, [app])
  assert.deepEqual(readdirSync(app), ['Contents'])
  assert.deepEqual(readdirSync(options.applications).sort(), ['Munni.app', 'munni'])
})

test('a running app or one reopened during packaging prevents replacement', mac, async t => {
  const { options, opened, version } = setup(t)
  for (const blockAt of [1, 2]) {
    let checks = 0
    await assert.rejects(updateLocal({ ...options, stopped() {
      if (++checks === blockAt) throw new Error('running')
    } }), /running/)
    assert.equal(version(), 'old')
    assert.deepEqual(opened, [])
    assert.deepEqual(readdirSync(options.applications).sort(), ['Munni.app', 'munni'])
  }
})

test('a different app with the same filename is left alone', mac, async t => {
  const { options, opened, version } = setup(t, 'example.other')
  await assert.rejects(updateLocal(options), /Unexpected bundle/)
  assert.equal(version(), 'old')
  assert.deepEqual(opened, [])
})
