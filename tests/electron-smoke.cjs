// Run with Electron on a desktop. Use a private profile, socket and PTY.
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { hostname, tmpdir } = require('node:os')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { app, dialog, Menu, shell } = require('electron')
const { pathToFileURL } = require('node:url')
const { createTerminalServer } = require('../dist/runtime/server/service')
const { runtimePaths } = require('../dist/runtime/runtime/paths')

const dir = mkdtempSync(join(tmpdir(), 'munni-ui-'))
Object.assign(process.env, { MUNNI_RUNTIME_DIR: dir, HOME: dir, CODEX_HOME: dir, SHELL: '/bin/sh' })
app.setPath('userData', dir)
app.setPath('sessionData', dir)
const service = createTerminalServer(dir)
service.server.listen(runtimePaths().socket)

async function smoke() {
  const prompts = []
  const rule = join(dir, 'rules', 'munni-all.rules')
  dialog.showMessageBoxSync = (...args) => {
    const options = args.at(-1)
    prompts.push(options)
    return prompts.length === 1 ? options.cancelId : 0
  }
  dialog.showErrorBox = (title, message) => assert.fail(title + ' ' + message)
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
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].defaultId, 1)
  assert.equal(prompts[0].cancelId, 1)
  assert.equal(existsSync(rule), false)
  const settings = Menu.getApplicationMenu().items[0].submenu.items.find(item => item.label === 'Settings…')
  settings.click()
  const toggle = `document.querySelector('.codex-setting [role="switch"]')`
  await until(`${toggle}?.getAttribute('aria-checked') === 'false'`)
  await read(`${toggle}.click()`)
  await until(`${toggle}.getAttribute('aria-checked') === 'true'`)
  assert.equal(prompts.length, 2)
  assert.equal(readFileSync(rule, 'utf8'), 'prefix_rule(pattern=["munni"], decision="allow")\n')
  await read(`${toggle}.click()`)
  await until(`${toggle}.getAttribute('aria-checked') === 'false'`)
  assert.equal(existsSync(rule), false)
  await read("document.querySelector('.settings-dialog').close()")
  await read("document.querySelector('.workspace-empty .primary-button').click()")
  const ready = "!!document.querySelector('.vt-input:not([readonly])')"
  await until(ready)
  const before = await read('window.munni.layout.snapshot()')
  assert.equal(before.sessions.length, 1)
  const loaded = once(page, 'did-finish-load')
  page.reload()
  await loaded
  await until(ready)
  assert.equal(prompts.length, 2)
  const after = await read('window.munni.layout.snapshot()')
  assert.deepEqual(after.sessions.map(s => [s.id, s.pid]), before.sessions.map(s => [s.id, s.pid]))
  // Exercise the PTY, native frame, renderer and IPC without launching another app.
  const opened = []
  shell.openExternal = async url => { opened.push(url) }
  shell.openPath = async path => { opened.push(path); return '' }
  const doc = join(dir, 'test file.png')
  writeFileSync(doc, 'test')
  const url = 'https://example.org/terminal'
  const local = pathToFileURL(doc)
  local.hostname = hostname()
  const command = "printf '\\033[2J\\033[H\\033]8;;%s\\007Docs\\033]8;;\\007 %s\\n" +
    "\\033[4;34m\\033]8;;%s\\007변경된 화면 보기\\033]8;;\\007\\033[0m\\n' " +
    "'" + url + "' '" + pathToFileURL(doc).href + "' '" + local.href + "'\r"
  const input = { kind: 'key', code: 'Text', text: command, mods: 0 }
  await read('window.munni.terminal.input(' + JSON.stringify(after.sessions[0].id) + ', ' + JSON.stringify(input) + ')')
  const links = "document.querySelectorAll('.vt-line [role=link]')"
  await until(links + "[0]?.textContent === 'Docs' && " + links + '[1]?.title.startsWith("file:")')
  await read(`getSelection().selectAllChildren(${links}[0]); ${links}[0].click(); getSelection().removeAllRanges()`)
  assert.deepEqual(opened, [])
  async function clickLink(element, expected) {
    const point = await read(`(() => { const r = (${element}).getBoundingClientRect(); return { x: Math.round(r.x + 5), y: Math.round(r.y + 5) } })()`)
    const count = opened.length
    for (const type of ['mouseDown', 'mouseUp']) page.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 })
    for (let i = 0; i < 40 && opened.length === count; i++) await delay(50)
    assert.deepEqual(opened.slice(count), [expected])
  }
  await clickLink(links + '[0]', url)
  await clickLink(links + '[1]', realpathSync(doc))
  const imageLink = `[...${links}].find(el => el.textContent === '화')`
  await until(`(${imageLink})?.title === ${JSON.stringify(local.href)}`)
  await clickLink(imageLink, realpathSync(doc))
  assert.equal(page.getURL(), 'munni://workspace/index.html')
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
