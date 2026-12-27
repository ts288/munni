const assert = require('node:assert/strict')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const { app, globalShortcut, Menu, screen } = require('electron')
const { request } = require('../../dist/runtime/cli/common')
const pty = require('node-pty')
const { quickBounds } = require('../../dist/runtime/main/quick-settings')

// Run after the other checks, with an empty workbench in the smoke test's private server.
module.exports = async function checkQuick(win, read, until) {
  const snapshot = () => read('window.munni.layout.snapshot()')
  const main = await read('window.munni.layout.createTab({})')
  const other = await read('window.munni.layout.createTab({})')
  const focus = id => 'document.querySelector(\'.terminal-pane.is-active\')?.dataset.paneId === ' + JSON.stringify(id)
  await until(focus(main.paneId))
  const open = async () => {
    const created = once(app, 'browser-window-created')
    await read('window.munni.quick.open()')
    const [, panel] = await created
    const web = panel.webContents
    const query = code => web.executeJavaScript(code)
    async function wait(code) {
      for (let i = 0; i < 150; i++) {
        if (await query(code)) return
        await delay(30)
      }
      throw new Error('Quick window timeout: ' + code + ' ' + await query('JSON.stringify([document.body.innerText.slice(0,400),document.activeElement.tagName,document.querySelector("textarea")?.value, document.hasFocus()])'))
    }
    await wait('!!document.querySelector(".quick-session")')
    const key = (keyCode, modifiers = []) => {
      web.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
      // Chromium generates a separate character event for native text input.
      if (keyCode === 'Enter' && modifiers.includes('shift')) web.sendInputEvent({ type: 'char', keyCode: '\r', modifiers })
      web.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    }
    async function close(keyCode, modifiers) {
      const closed = once(panel, 'closed')
      if (keyCode === '×') {
        const rect = await query('document.querySelector(".quick-session header button[aria-label*=Esc]").getBoundingClientRect().toJSON()')
        const x = Math.floor(rect.x + rect.width / 2)
        const y = Math.floor(rect.y + rect.height / 2)
        for (const type of ['mouseDown', 'mouseUp']) web.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 })
      } else key(keyCode, modifiers)
      await Promise.race([closed, delay(3000).then(() => assert.fail('Quick window stayed open on ' + keyCode))])
    }
    return { query, wait, key, close, panel }
  }
  const ready = 'document.activeElement.matches(".quick-composer textarea")'
  const cmd = [process.platform === 'darwin' ? 'meta' : 'control']
  async function hideMacApp() {
    app.hide()
    for (let i = 0; i < 50 && (app.isActive() || !app.isHidden()); i++) await delay(20)
    assert.equal(app.isActive(), false)
    assert.equal(app.isHidden(), true)
  }
  assert.equal(!!await read('window.munni.quick.shortcut()'), globalShortcut.isRegistered('CommandOrControl+Shift+Space'))
  const spawn = pty.spawn
  const launches = []
  // No live model or shell commands from the composer. Keep real PTYs and
  // send known hook events through the same isolated server as the workbench.
  pty.spawn = (shell, args, options) => {
    if (options.env.MUNNI_QUICK_SESSION !== '1') return spawn(shell, args, options)
    const provider = args.at(-1).split(/[ \n]/)[0]
    assert.ok(['codex', 'claude'].includes(provider))
    const terminal = spawn('/bin/sh', ['-c', "printf 'private-exec-log\\r\\n› '; read ignored"], options)
    Object.defineProperty(terminal, 'process', { get: () => provider })
    const writes = []
    terminal.write = data => writes.push(data)
    launches.push({ provider, writes })
    return terminal
  }
  try {
    // A shortcut over a different macOS app should take keyboard input only
    // in the panel and leave the workbench in the background on dismissal.
    if (process.platform === 'darwin') {
      await hideMacApp()
      const activations = []
      const activated = () => activations.push('app')
      const focused = () => activations.push('workbench')
      app.on('did-become-active', activated)
      win.on('focus', focused)
      win.on('show', focused)
      try {
        const floating = await open()
        await floating.wait('document.hasFocus() && !!document.querySelector(".quick-picker")')
        await floating.close('Escape')
        await delay(100)
        assert.deepEqual(activations, [])
        assert.equal(app.isActive(), false)
        assert.equal(win.isFocused(), false)
        assert.equal(win.isVisible(), false)

        const clicked = await open()
        await clicked.wait('document.hasFocus() && !!document.querySelector(".quick-picker")')
        // sendInputEvent bypasses AppKit. Reproduce macOS activating the
        // application on mouse-down before Chromium receives the click.
        app.focus({ steal: true })
        clicked.panel.focus()
        for (let i = 0; i < 50 && !activations.includes('app'); i++) await delay(20)
        assert.deepEqual(activations, ['app'])
        await clicked.close('×')
        for (let i = 0; i < 50 && app.isActive(); i++) await delay(20)
        assert.deepEqual(activations, ['app'])
        assert.equal(app.isActive(), false)
        assert.equal(win.isFocused(), false)
        assert.equal(win.isVisible(), false)
        assert.equal(await read(focus(main.paneId)), true)
      } finally {
        win.off('focus', focused)
        win.off('show', focused)
        app.off('did-become-active', activated)
        app.show()
        win.show()
        win.focus()
      }
    }
    let view = await open()
    const picker = 'document.querySelectorAll(".quick-picker button")'
    await view.wait(picker + '.length === 2')
    const area = screen.getDisplayMatching(view.panel.getBounds()).workArea
    assert.deepEqual(view.panel.getBounds(), quickBounds(area, 'bottom-center'))
    const moved = { ...view.panel.getBounds(), x: area.x + 32, y: area.y + 50 }
    view.panel.setBounds(moved)
    await read('window.munni.quick.open()')
    assert.deepEqual(view.panel.getBounds(), moved)
    assert.equal(await view.query('window.munni.quick.isWindow'), true)
    assert.equal(await view.query('typeof window.require'), 'undefined')
    assert.equal(await view.query('document.activeElement.getAttribute("aria-current")'), 'true')
    await view.query(picker + '[0].click()')
    await view.wait(ready)
    const paneA = (await snapshot()).tabs.find(t => t.id === main.tabId).pages.at(-1)
    await until('document.querySelectorAll(".terminal-tab-select").length === 2')
    assert.equal(await read(focus(main.paneId)), true)
    const active = id => 'document.querySelector(".quick-chat")?.dataset.paneId === ' + JSON.stringify(id)
    await view.wait(active(paneA.id))
    assert.equal(launches[0].provider, 'codex')
    const link = { tabId: main.tabId, sessionId: paneA.sessionId, paneId: paneA.id }
    const agent = { ...link, provider: 'codex', conversationId: 'quick-check' }
    await request('agent.bind', { ...agent, source: 'startup', cwd: process.env.MUNNI_RUNTIME_DIR })
    await view.wait('!document.querySelector(".quick-status")')
    assert.equal(await view.query('!!document.querySelector(".vt-input")'), false)
    await assert.rejects(view.query('window.munni.terminal.attach(' + JSON.stringify(link.sessionId) + ')'))
    view.panel.focus()
    await view.wait('document.hasFocus() && ' + ready)
    await view.panel.webContents.insertText('한글')
    await view.wait('document.activeElement.value === "한글"')
    await view.query('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,isComposing:true}))')
    view.key('Enter', ['shift'])
    await view.wait('document.activeElement.value === "한글\\n"')
    assert.equal(launches[0].writes.length, 0)
    await view.panel.webContents.insertText('테스트')
    view.key('Enter')
    await view.wait('!!document.querySelector(".quick-user")')
    assert.deepEqual(launches[0].writes, ['\x1b[200~한글\n테스트\x1b[201~\r'])
    await request('agent.signal', { ...agent, signal: 'submit', quickText: '한글\n테스트' })
    await request('agent.signal', { ...agent, signal: 'permission' })
    await view.wait('!!document.querySelector(".quick-status.waiting button")')
    await request('agent.signal', { ...agent, signal: 'stop', quickText: '**완료**\n\n![secret](https://example.invalid/secret)' })
    await view.wait('!!document.querySelector(".quick-answer strong")')
    assert.equal(await view.query('document.querySelectorAll(".quick-user").length'), 1)
    assert.equal(await view.query('!!document.querySelector(".quick-answer img")'), false)
    assert.equal(await view.query('document.body.innerText.includes("private-exec-log")'), false)
    await view.panel.webContents.insertText('다음')
    await view.wait('!!document.querySelector(".quick-composer button:enabled")')
    await view.close('Enter', cmd)
    assert.equal(launches[0].writes.length, 2)
    await request('agent.signal', { ...agent, signal: 'submit', quickText: '다음' })
    await request('agent.signal', { ...agent, signal: 'stop', quickText: '두 번째 답변' })
    view = await open()
    await view.wait(active(paneA.id) + ' && ' + ready)
    await view.wait('document.body.innerText.includes("두 번째 답변")')
    assert.deepEqual(view.panel.getBounds(), moved)
    Menu.getApplicationMenu().items[0].submenu.items.find(item => item.label === 'Settings…').click()
    const select = 'document.querySelector(".quick-setting select")'
    await until(select + '?.value === "codex"')
    await read('document.querySelectorAll(".quick-setting button")[2].click()')
    await until('document.querySelectorAll(".quick-setting button")[2].getAttribute("aria-pressed") === "true"')
    assert.deepEqual(view.panel.getBounds(), quickBounds(area, 'bottom-right'))
    const adjusted = { x: area.x + 61, y: area.y + 54, width: 456, height: 478 }
    view.panel.setBounds(adjusted)
    await read(select + '.value="claude";' + select + '.dispatchEvent(new Event("change", {bubbles:true}))')
    await until(select + '.value === "claude" && !' + select + '.disabled')
    assert.deepEqual(view.panel.getBounds(), adjusted)
    await read('document.querySelector(".settings-dialog").close()')
    view.panel.focus()
    view.key('N', cmd)
    await view.wait(picker + '.length === 2')
    await view.query(picker + '[1].click()')
    await view.wait(ready)
    assert.equal(launches[1].provider, 'claude')
    const paneB = (await snapshot()).tabs.find(t => t.id === other.tabId).pages.at(-1)
    await view.wait(active(paneB.id))
    await until('document.querySelectorAll(".sessions-section .session-select").length === 2')
    assert.equal(await read(focus(main.paneId)), true)
    await view.close('Escape')
    assert.equal(await read(focus(main.paneId)), true)
    // Returning follows the workbench's current workspace, not the last
    // workspace picked inside the quick window.
    view = await open()
    await view.wait(active(paneA.id) + ' && ' + ready)
    assert.deepEqual(view.panel.getBounds(), adjusted)
    await view.close('Escape')
    await read('document.querySelectorAll(".tabs-section .session-select")[1].click()')
    await until(focus(other.paneId))
    await read('document.querySelector("[aria-label=\'Add terminal to workspace\']").click()')
    await until('document.querySelectorAll(".terminal-tab-select").length === 3 && !(' + focus(other.paneId) + ')')
    const previous = await read('document.querySelector(".terminal-pane.is-active").dataset.paneId')
    assert.notEqual(previous, paneB.id)
    const loaded = once(win.webContents, 'did-finish-load')
    win.webContents.reload()
    await loaded
    // Wait for the first painted frame before hiding the workbench. The
    // renderer announces readiness after attachment, once a frame arrives.
    await until('!!document.querySelector(".terminal-pane.is-active .vt-line") && !!document.querySelector(".terminal-pane.is-active .vt-input:not([readonly])")')
    if (process.platform === 'darwin') await hideMacApp()
    view = await open()
    await view.wait(active(paneB.id) + ' && ' + ready)
    assert.equal(await read(focus(previous)), true)
    assert.deepEqual(view.panel.getBounds(), adjusted)
    const closed = once(view.panel, 'closed')
    await view.query('document.querySelector("[aria-label=\'본창에서 열기\']").click()')
    await closed
    await until(focus(paneB.id))
    if (process.platform === 'darwin') {
      await until('document.hasFocus()')
      assert.ok(win.isFocused())
    }
    await read('document.querySelector(".session-list button").click()')
    await until(focus(main.paneId))
    view = await open()
    await view.wait(active(paneA.id) + ' && ' + ready)
    assert.deepEqual(view.panel.getBounds(), adjusted)
    assert.equal((await snapshot()).sessions.length, 5)
    await read('window.munni.terminal.kill(' + JSON.stringify(paneA.sessionId) + ')')
    await view.wait(picker + '.length === 2')
    await view.close('Escape')
  } finally { pty.spawn = spawn }
}
