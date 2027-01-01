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
  const history = require('../../dist/runtime/server/chat-history')
  const stored = []
  history.readHistory = async () => history.projectTurns(stored)
  const save = (question,answer) => stored.unshift({ id:'api'+stored.length, status:'completed', items:[
    {type:'userMessage',id:'u',content:[{type:'text',text:question}]},
    {type:'agentMessage',id:'a',phase:'final_answer',text:answer}
  ]})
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
    const onData = terminal.onData.bind(terminal)
    const launch = { provider, writes }
    Object.defineProperty(terminal, 'onData', { value: fn => {
      launch.output = fn
      return onData(fn)
    } })
    launches.push(launch)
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
    const board = () => request('requests.show', { tabId: link.tabId })
    assert.equal((await board()).enabled, true)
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
    for (let i=0; i<80 && !launches[0].writes.length; i++) await delay(15)
    assert.deepEqual(launches[0].writes, ['\x1b[200~한글\n테스트\x1b[201~\r'])
    stored.push({ id: 'api0', status: 'inProgress', startedAt: Math.floor(Date.now()/1000),
      items: [{type:'userMessage',id:'u',content:[{type:'text',text:'한글\n테스트'}]}] })
    await request('agent.bind', { ...agent, source: 'startup', cwd: process.env.MUNNI_RUNTIME_DIR })
    launches[0].output('\x1b[2J\x1b[H• Working (1s • esc to interrupt)')
    await view.wait('!!document.querySelector(".quick-composer button[aria-label=정지]:enabled")')
    const { revision } = await request('requests.list', { link })
    const { id } = await request('requests.start', { link, revision, kind: 'operation',
      title: '출력 확인', newGroup: '터미널' })
    assert.equal((await board()).items[0].turns[0].status, 'in_progress')
    launches[0].output('\x1b[2J\x1b[H› ')
    await request('agent.signal', { ...agent, signal: 'permission' })
    await view.wait('!!document.querySelector(".quick-status.waiting button")')
    assert.equal(await view.query('!!document.querySelector(".quick-composer button[aria-label=정지]")'), false)
    await request('requests.update', { link, id, summary: '출력 확인 완료', status: 'completed' })
    stored.length = 0
    save('한글\n테스트','**완료**\n\n![secret](https://example.invalid/secret)')
    await request('agent.signal', { ...agent, signal: 'stop', quickText: '**완료**\n\n![secret](https://example.invalid/secret)' })
    await view.wait('!!document.querySelector(".quick-answer strong")')
    assert.equal(await view.query('document.querySelectorAll(".quick-user").length'), 1)
    assert.equal(await view.query('!!document.querySelector(".quick-answer img")'), false)
    assert.equal(await view.query('document.body.innerText.includes("private-exec-log")'), false)
    assert.equal((await board()).items[0].turns[0].status, 'completed')
    await view.panel.webContents.insertText('다음')
    await view.wait('!!document.querySelector(".quick-composer button:enabled")')
    await view.close('Enter', cmd)
    assert.equal(launches[0].writes.length, 2)
    save('다음','두 번째 답변')
    await request('agent.signal', { ...agent, signal: 'stop', quickText: 'ignored' })
    view = await open()
    await view.wait(active(paneA.id) + ' && ' + ready)
    await view.wait('document.body.innerText.includes("두 번째 답변")')
    assert.deepEqual(view.panel.getBounds(), moved)
    // An ordinary workbench tab never becomes a shortcut session. Both chat
    // surfaces for the selected quick tab share the same draft and selection.
    await view.wait('document.querySelector(".quick-composer textarea:not([readonly])") !== null')
    await view.panel.webContents.insertText('같은 초안')
    await view.wait('document.activeElement.value === "같은 초안"')
    await view.query('document.activeElement.setSelectionRange(1,3)')
    await view.wait('document.activeElement.selectionStart===1 && document.activeElement.selectionEnd===3')
    await view.wait('window.munni.quick.read(' + JSON.stringify({...link,mode:'chat'}) + ').then(c=>c.editor.start===1 && c.editor.end===3)')
    await read('document.querySelectorAll(".terminal-tab-select")[1].click()')
    await until('document.querySelector(".quick-composer textarea")?.value==="같은 초안"')
    assert.deepEqual(await read('Array.from(document.querySelectorAll(".quick-answer"),e=>e.innerText)'),
      await view.query('Array.from(document.querySelectorAll(".quick-answer"),e=>e.innerText)'))
    assert.deepEqual(await read('Array.from(document.querySelectorAll(".quick-composer textarea"),e=>[e.selectionStart,e.selectionEnd])'),[[1,3]])
    await read('document.querySelectorAll(".terminal-tab-select")[0].click()')
    await until(focus(main.paneId))
    Menu.getApplicationMenu().items[0].submenu.items.find(item => item.label === 'Settings…').click()
    await until('document.querySelector("#settings-quick")?.checkVisibility()')
    await read('document.querySelector("#settings-quick").click()')
    const select = 'document.querySelector(".quick-setting select")'
    await until(select + '?.checkVisibility() && ' + select + '.value === "codex"')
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
    await until('document.querySelectorAll(".sessions-section li .session-select").length === 2')
    await until('document.querySelectorAll(".agent-group-toggle[aria-expanded=false]").length === 2')
    await read('document.querySelector(".agent-group-toggle").click()')
    await until('document.querySelectorAll(".agent-group ul:not([hidden])").length === 1')
    await read('document.querySelector(".sessions-section [aria-pressed=true]").click()')
    await until('document.querySelectorAll(".sessions-section > ul > li").length === 2')
    await read('localStorage.setItem("munni.groupAgentsByWorkspace", "false")')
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
    await until('document.querySelectorAll(".agent-group-toggle[aria-expanded=false]").length === 2')
    assert.deepEqual(await read('Array.from(document.querySelectorAll(".agent-group ul"), list => list.checkVisibility())'), [false, false])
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
