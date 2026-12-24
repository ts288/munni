// Run with Electron on a desktop. Use a private profile, socket and PTY.
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { app } = require('electron')
const { createTerminalServer } = require('../dist/runtime/server/service')
const { runtimePaths } = require('../dist/runtime/runtime/paths')

const dir = mkdtempSync(join(tmpdir(), 'munni-ui-'))
Object.assign(process.env, { MUNNI_RUNTIME_DIR: dir, HOME: dir, SHELL: '/bin/sh' })
app.setPath('userData', dir)
app.setPath('sessionData', dir)
const service = createTerminalServer(dir)
service.server.listen(runtimePaths().socket)

async function smoke() {
  const created = once(app, 'browser-window-created')
  require('../dist/runtime/main/index')
  const [, win] = await created
  const page = win.webContents
  const read = code => page.executeJavaScript(code)
  async function until(code) {
    for (let i = 0; i < 200; i++) {
      if (await read(code)) return
      await delay(50)
    }
    throw new Error('Timed out waiting for ' + code)
  }
  await once(page, 'did-finish-load')
  assert.equal(await read('typeof window.require'), 'undefined')
  await until("!!document.querySelector('.workspace-empty .primary-button:not(:disabled)')")
  await read("document.querySelector('.workspace-empty .primary-button').click()")
  const ready = "!!document.querySelector('.vt-input:not([readonly])')"
  await until(ready)
  const before = await read('window.munni.layout.snapshot()')
  assert.equal(before.sessions.length, 1)
  const loaded = once(page, 'did-finish-load')
  page.reload()
  await loaded
  await until(ready)
  const after = await read('window.munni.layout.snapshot()')
  assert.deepEqual(after.sessions.map(s => [s.id, s.pid]), before.sessions.map(s => [s.id, s.pid]))
  await read('window.munni.terminal.kill(' + JSON.stringify(after.sessions[0].id) + ')')
  await until("!!document.querySelector('.workspace-empty .primary-button:not(:disabled)')")
}

async function finish(error) {
  if (error) console.error(error)
  service.shutdown()
  await delay(250)
  app.exit(error ? 1 : 0)
}
app.once('quit', () => rmSync(dir, { recursive: true, force: true }))
setTimeout(() => finish(Error('Electron smoke test timed out')), 30000).unref()
smoke().then(() => finish(), finish)
