// Run with Electron on a desktop. Use a private profile, socket and PTY.
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { hostname, tmpdir } = require('node:os')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { app, clipboard, dialog, Menu, shell } = require('electron')
const { pathToFileURL } = require('node:url')
const { createTerminalServer } = require('../dist/runtime/server/service')
const { runtimePaths } = require('../dist/runtime/runtime/paths')

const dir = mkdtempSync(join(tmpdir(), 'munni-ui-'))
Object.assign(process.env, { MUNNI_RUNTIME_DIR: dir, HOME: dir, CODEX_HOME: dir, SHELL: '/bin/sh' })
app.setPath('userData', dir)
app.setPath('sessionData', dir)
const service = createTerminalServer(dir)
service.server.listen(runtimePaths().socket)

// A real PTY client that expands a summary only on an exact SGR click.
// Store reports in the private profile so the test can check drag ownership.
function mouseClient() {
  const log = __filename + '.log'
  process.stdin.setRawMode(true)
  process.stdout.write('\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[2J\x1b[H▸ Ran npm test\r\ncopy this text')
  let received = ''
  process.stdin.on('data', chunk => {
    require('node:fs').appendFileSync(log, chunk)
    received += chunk
    if (received.includes('\x1b[<0;1;1M\x1b[<0;1;1m')) {
      process.stdout.write('\x1b[H▾ Ran npm test\x1b[3;1HExpanded')
      received = ''
    }
    if (chunk.includes(3)) {
      process.stdout.write('\x1b[?1003l\x1b[?1006l\x1b[?1049l\x1b[2J\x1b[Hplain text\r\n')
      process.exit(0)
    }
  })
}

async function checkTerminalIme(page, read, until, reports) {
  const field = "document.querySelector('.vt-input')"
  const compose = text => page.debugger.sendCommand('Input.imeSetComposition', {
    text, selectionStart: text.length, selectionEnd: text.length,
  })
  const backspace = () => {
    for (const type of ['keyDown', 'keyUp']) page.sendInputEvent({ type, keyCode: 'Backspace' })
  }
  const start = reports().length
  page.debugger.attach()
  try {
    await page.insertText('a메')
    await compose('ㅁ')
    await until(field + ".value === 'ㅁ'")
    // Chromium can delete the preedit without dispatching compositionend.
    backspace()
    await until(field + ".value === ''")
    assert.equal(await read(field + ".classList.contains('composing')"), false, 'deleting the last jamo ends composition')
    backspace()
    backspace()

    await compose('ㅎ')
    await compose('한')
    await page.debugger.sendCommand('Input.insertText', { text: '한' })
    await compose('ㄱ')
    await compose('')
    await compose('글')
    await read(field + '.blur(); ' + field + '.focus()')
    backspace()
    await page.insertText('!')
    for (let i = 0; i < 40 && !reports().slice(start).includes('!'); i++) await delay(25)
    // The raw-mode client also receives mouse motion reports.
    const keys = reports().slice(start).replace(/\x1b\[<[\d;]+[Mm]/g, '')
    assert.equal(keys, 'a메\x7f\x7f한글\x7f!', 'only committed text and subsequent Backspaces reach the PTY')
  } finally {
    page.debugger.detach()
  }
}

async function checkMouse(page, read, until, sessionId) {
  const script = join(dir, 'mouse.cjs')
  writeFileSync(script, '(' + mouseClient.toString() + ')()')
  const input = text => read('window.munni.terminal.input(' + JSON.stringify(sessionId) + ', ' +
    JSON.stringify({ kind: 'key', code: 'Text', text, mods: 0 }) + ')')
  const copies = []
  clipboard.writeText = text => { copies.push(text) }
  await input('node "$MUNNI_RUNTIME_DIR/mouse.cjs"\r')
  const surface = "document.querySelector('.terminal-surface')"
  const toast = "document.querySelector('.terminal-copy-toast')"
  await until(surface + ".textContent.includes('▸ Ran npm test')")
  const { x, y } = await read('(' + surface + ').getBoundingClientRect().toJSON()')
  const { cellWidth, cellHeight } = require('../dist/runtime/shared/terminal-metrics')
  function mouse(type, col, row, modifiers = [], button = 'left') {
    page.sendInputEvent({ type, x: Math.round(x + cellWidth * col + 1), y: Math.round(y + cellHeight * row + 5),
      button, clickCount: 1, modifiers })
  }
  async function checkMenu(modifiers = [], button = 'right') {
    const menu = "document.querySelector('.terminal-pane.is-active .pane-actions:popover-open')"
    mouse('mouseDown', 2, 1, modifiers, button)
    mouse('mouseUp', 2, 1, modifiers, button)
    await until(menu + "?.textContent.includes('Split Right')")
    await read(menu + '.hidePopover()')
  }
  function drag(row, shift = false) {
    const mods = shift ? ['shift'] : []
    mouse('mouseDown', 0, row, mods)
    mouse('mouseMove', 4, row, [...mods, 'leftButtonDown'])
    mouse('mouseUp', 4, row, mods)
  }
  // On macOS a focused textarea with no caret loses Korean IME composition.
  const hasCaret = "document.activeElement.matches('.vt-input') && getSelection().type === 'Caret'"
  await read("document.querySelector('.vt-input').focus()")
  assert.equal(await read(hasCaret), true, 'terminal starts with an insertion point')
  await checkMenu()
  await checkMenu(['shift'])
  if (process.platform === 'darwin') await checkMenu(['control'], 'left')
  mouse('mouseDown', 0, 0)
  mouse('mouseUp', 0, 0)
  await until(surface + ".textContent.includes('Expanded')")
  assert.equal(await read(hasCaret), true, 'a reported click preserves the IME insertion point')
  drag(1)
  const reports = () => readFileSync(script + '.log', 'utf8')
  assert.doesNotMatch(reports(), /\x1b\[<\d+;3;2[Mm]/, 'menu clicks must not reach the PTY')
  for (let i = 0; i < 40 && !reports().includes('\x1b[<0;5;2m'); i++) await delay(25)
  assert.ok(reports().includes('\x1b[<0;1;2M\x1b[<32;5;2M\x1b[<0;5;2m'), JSON.stringify(reports()))
  assert.deepEqual(copies, [])
  assert.equal(await read('!!' + toast), false)
  const before = reports()
  drag(1, true)
  await until(toast + "?.textContent.includes('복사했어요')")
  assert.deepEqual(copies, ['copy'])
  assert.equal(reports(), before)
  mouse('mouseDown', 2, 1)
  mouse('mouseUp', 2, 1)
  await until(hasCaret)
  assert.deepEqual(copies, ['copy'])
  await checkTerminalIme(page, read, until, reports)
  await input('\x03')
  await until(surface + ".textContent.includes('plain text')")
  await checkMenu()
  drag(0)
  await until(toast + "?.textContent.includes('복사했어요')")
  await until('!' + toast)
  assert.deepEqual(copies, ['copy', 'plai'])
}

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
  const tab = id => `document.querySelector('#settings-${id}')`
  const selected = id => `${tab(id)}?.getAttribute('aria-selected') === 'true' &&
    document.querySelector('.settings-dialog h3')?.textContent === ${tab(id)}.textContent`
  const key = (keyCode, modifiers = []) => {
    for (const type of ['keyDown', 'keyUp']) page.sendInputEvent({ type, keyCode, modifiers })
  }
  settings.click()
  await until(selected('theme'))
  assert.equal(await read('document.activeElement === ' + tab('theme')), true)
  await read("document.querySelector('.theme-setting button').click()")
  await until("document.documentElement.dataset.theme === 'light'")
  await read(tab('theme') + '.focus()')
  key('Up')
  await until(selected('server'))
  assert.equal(await read("document.querySelector('.server-setting').innerText.includes('Terminal server')"), true)
  key('Down')
  await until(selected('theme'))
  key('Down')
  await until(selected('quick'))
  key('Tab')
  await until('document.activeElement.matches(".quick-setting select")')
  assert.equal(await read('document.querySelectorAll(".quick-setting input")[1].disabled'), true)
  await read(tab('notification') + '.click()')
  await until(selected('notification'))
  assert.equal(await read("document.querySelectorAll('.notification-setting button').length"), 2)
  await read(tab('codex') + '.click()')
  await until(selected('codex'))
  const toggle = `document.querySelector('.codex-setting [role="switch"]')`
  await until(`${toggle}?.checkVisibility() && ${toggle}.getAttribute('aria-checked') === 'false'`)
  await read(`${toggle}.click()`)
  await until(`${toggle}.getAttribute('aria-checked') === 'true'`)
  assert.equal(prompts.length, 2)
  assert.equal(readFileSync(rule, 'utf8'), 'prefix_rule(pattern=["munni"], decision="allow")\n')
  await read(`${toggle}.click()`)
  await until(`${toggle}.getAttribute('aria-checked') === 'false'`)
  assert.equal(existsSync(rule), false)
  await read("document.querySelector('.settings-dialog .icon-button').click()")
  await until("!document.querySelector('.settings-dialog')")
  const pty = require('node-pty')
  const spawn = pty.spawn
  let primary
  pty.spawn = (...args) => primary = spawn(...args)
  const ready = "!!document.querySelector('.vt-input:not([readonly])')"
  try {
    await read("document.querySelector('.workspace-empty .primary-button').click()")
    await until(ready)
  } finally { pty.spawn = spawn }
  await read("document.querySelector('.vt-input').focus()")
  if (process.platform === 'darwin') key(',', ['meta'])
  else settings.click()
  await until(selected('theme'))
  assert.equal(await read("document.querySelector('.theme-setting [aria-pressed=true]').textContent"), 'Light')
  await read("document.querySelector('.theme-setting button:last-child').click()")
  await until("document.documentElement.dataset.theme === 'dark'")
  await read(tab('quick') + '.click()')
  await until(selected('quick'))
  settings.click()
  assert.equal(await read(`new Promise(resolve => requestAnimationFrame(() => resolve(
    document.querySelectorAll('.settings-dialog[open]').length === 1 && ${selected('quick')}
  )))`), true, 'opening settings again preserves the current section')
  key('Escape')
  await until("!document.querySelector('.settings-dialog') && document.activeElement.matches('.vt-input')")
  if (process.platform === 'darwin') {
    key(',', ['meta'])
    await until(selected('theme'))
    key('W', ['meta'])
    await until("!document.querySelector('.settings-dialog') && document.activeElement.matches('.vt-input')")
  }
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
  await checkMouse(page, read, until, after.sessions[0].id)
  // An empty task still has a Dev node. A plan arriving later must keep it
  // selected and insert its integration checks immediately above it.
  const { request } = require('../dist/runtime/cli/common')
  const { id: sessionId, paneId } = after.sessions[0]
  const pane = { sessionId, paneId, tabId: after.tabs[0].id }
  // The history does not need a Task. Simulate a verified agent only in this private test server.
  const treeButton = `document.querySelector('[title="Task tree"]')`
  await read(treeButton + '.click()')
  const enable = "document.querySelector('.request-consent button')"
  const disable = "document.querySelector('.requests .request-heading .request-actions button:last-child')"
  await until(disable + "?.textContent.trim() === '자동 기록 끄기'")
  assert.equal(await read("!!" + enable), false)
  await read(disable + '.click()')
  await until("!!" + enable)
  await read(enable + '.click()')
  await until("!!document.querySelector('.request-empty')")
  // The hook and the background process poll must see the same foreground.
  Object.defineProperty(primary, 'process', { configurable: true, get: () => 'claude' })
  try {
    const agent = { sessionId, paneId, provider: 'claude', conversationId: 'preview' }
    await request('agent.bind', { ...agent, source: 'startup', cwd: dir })
    const { ticket } = await request('agent.signal', { ...agent, signal: 'submit' })
    const catalog = await request('requests.list', { link: pane, ticket })
    assert.equal(catalog.items.length, 0)
    const turn = await request('requests.start', { link: pane, ticket, revision: catalog.revision,
      kind: 'change', title: '한글 입력 수정', newGroup: '앱 화면 개선' })
    const card = "document.querySelector('.request-card')"
    await until(card + "?.textContent.includes('한글 입력 수정')")
    await read(card + '.click()')
    const groupName = "document.querySelector('.topic-toggle strong')"
    await until(groupName + "?.textContent === '앱 화면 개선'")
    const submitGroup = async title => {
      await until("!!document.querySelector('.topic-form input')")
      await read(`(() => {
        const input = document.querySelector('.topic-form input')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(title)})
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      await read("document.querySelector('.topic-form').requestSubmit()")
    }
    await read("document.querySelector('.topic-heading .text-action').click()")
    await submitGroup('작업 화면')
    await until(groupName + "?.textContent === '작업 화면'")
    await read(`(() => {
      const select = document.querySelector('.request-move select')
      select.value = 'new'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    await submitGroup('터미널 입력')
    await until(groupName + "?.textContent === '터미널 입력'")
    await request('requests.update', { link: pane, id: turn.id, summary: '입력 확인', status: 'completed', test: 'passed' })
    await request('agent.signal', { ...agent, signal: 'stop' })
    await until(card + "?.textContent.includes('완료')")
    assert.equal(await read("!!document.querySelector('.requests-done')"), false)
    await read(card + '.click()')
    await until("document.querySelector('.request-inspector')?.textContent.includes('테스트 통과')")
    assert.equal((await request('pane.current', { sessionId })).taskId, null)
    const next = await request('agent.signal', { ...agent, signal: 'submit' })
    const current = await request('requests.list', { link: pane, ticket: next.ticket })
    assert.deepEqual(current.groups.map(g => g.title), ['작업 화면', '터미널 입력'])
    assert.equal(current.items[0].groupId, current.groups[1].id)
    await request('agent.signal', { ...agent, signal: 'stop' })
  } finally { delete primary.process }
  await read("document.querySelector('.request-switch button:last-child').click()")
  await until("!!document.querySelector('.task-recovery .task-picker')")
  await read(`document.querySelector('[title="Terminal view"]').click()`)
  await read(`window.munni.tasks.create(${JSON.stringify(pane)}, 'Preview', ${JSON.stringify(dir)})`)
  const taskId = await read('(async () => (await window.munni.layout.snapshot()).sessions[0].taskId)()')
  assert.ok(taskId)
  await read('document.querySelector(\'[title="Task tree"]\').click()')
  const dev = `document.querySelector('[data-step="dev:${taskId}"]')`
  await until(dev + "?.textContent.includes('계획 필요')")
  await read("document.querySelector('.request-switch button').click()")
  await until("document.querySelector('.request-plan')?.textContent.includes('Preview')")
  await read("document.querySelector('.request-plan').click()")
  await until(dev + "?.textContent.includes('계획 필요')")
  await read(dev + '.click()')
  await until("document.querySelector('.detail-sidebar')?.textContent.includes('먼저 메인 에이전트')")
  const preview = await request('plan.update', { taskId, plan: { goal: '로그인 흐름 검증', approach: 'Check', prs: [], tests: [
    { id: 'flow', level: 'integration', name: 'Flow', type: 'Integration', purpose: 'Check', given: 'A', when: 'B', then: 'C' },
  ] } })
  await until(dev + "?.textContent.includes('설정 필요') && " + dev + "?.dataset.row === '1'")
  assert.equal(await read(dev + ".getAttribute('aria-pressed')"), 'true')
  assert.equal(await read("document.querySelectorAll('[data-step^=\"dev:\"]').length"), 1)
  await until("document.querySelector('.detail-sidebar')?.textContent.includes('Docker Compose')")
  // An outstanding request from another terminal stays reachable from Dev
  // and the workspace overview. Visiting the terminal does not answer it.
  // Only a controlled PTY sees implementation requests. Nothing goes to a model.
  const writes = []
  let advance, worker
  pty.spawn = (shell, args, options) => {
    const script = ['idle', 'blocked:kind=permission', 'working'].map(state =>
      "printf '\\033]7501;app=codex:state=" + state + "\\007'; read ignored").join('; ')
    const terminal = spawn('/bin/sh', ['-c', script], options)
    Object.defineProperty(terminal, 'process', { get: () => 'codex' })
    const write = terminal.write.bind(terminal)
    advance = () => write('\r')
    terminal.write = data => writes.push(data)
    return terminal
  }
  try { worker = await request('tab.addPage', { tabId: pane.tabId, name: 'API' }) }
  finally { pty.spawn = spawn }
  assert.equal(worker.taskId, taskId)
  const addNote = fields => request('work.add', { taskId, sessionId: worker.sessionId, ...fields })
  await addNote({ kind: 'turn', question: '로그인 흐름을 검증해 줘.', summary: '계획을 등록했어요.', action: '계획을 검토해 주세요.' })
  await addNote({ kind: 'decision', summary: '별도 환경에서 검증', reason: '기존 세션의 작업을 보존하기 위해서예요.' })
  await addNote({ kind: 'progress', summary: '통합 테스트 준비 완료', next: '테스트 실행' })
  const note = await addNote({ kind: 'question', summary: '테스트에 사용할 계정을 선택해 주세요.' })
  const waiting = "document.querySelector('.detail-sidebar .needs-reply button')"
  await until(waiting + "?.textContent.includes('테스트에 사용할 계정')")
  await until(waiting + "?.textContent.includes('API · Codex')")
  await read("document.querySelector('.request-switch button').click()")
  await until("!!document.querySelector('.request-plan') && " + waiting + "?.textContent.includes('답변 대기')")
  await read(waiting + '.click()')
  await until("document.activeElement.closest('.terminal-pane.is-active')?.dataset.paneId === " + JSON.stringify(worker.paneId))
  assert.equal(await read("document.activeElement.matches('.vt-input:not([readonly])')"), true)
  await until("document.querySelector('.activity-panel')?.textContent.includes('기존 세션의 작업')")
  assert.equal(await read("document.querySelectorAll('.needs-reply').length"), 1)
  await read("document.querySelector('.resume-checkpoint button').click()")
  await addNote({ kind: 'resolution', resolves: note.seq, summary: '테스트 전용 계정 사용' })
  await until("!document.querySelector('.needs-reply') && document.querySelector('.resume-checkpoint')?.textContent.includes('지난 확인 이후 1건')")
  await read("document.querySelector('.attention-row').click()")
  const implement = 'document.querySelector(".tree-plan-actions button[title^=현재]:not(:disabled)")'
  await until('!!' + implement)
  await read(implement + '.click()')
  await until("!!document.querySelector('.attention-empty') && document.querySelector('.stage-summary')?.textContent.includes('구현 요청 전달됨')")
  assert.equal(writes.filter(text => text.includes('Munni 계획대로 구현 요청')).length, 1)
  advance()
  await until(waiting + "?.textContent.includes('권한 승인 대기')")
  await read(waiting + '.click()')
  await until("document.activeElement.closest('.terminal-pane.is-active')?.dataset.paneId === " + JSON.stringify(worker.paneId))
  advance()
  await until("!!document.querySelector('.attention-empty')")
  await read(`window.munni.terminal.kill(${JSON.stringify(worker.sessionId)})`)
  await read(treeButton + '.click()')
  await until("!!document.querySelector('.request-switch')")
  if (await read("!!document.querySelector('.request-plan')")) await read("document.querySelector('.request-plan').click()")
  await until('!!' + dev)
  await read(dev + '.click()')
  await until("document.querySelector('.detail-sidebar')?.textContent.includes('Docker Compose')")
  // Exercise the actual button, IPC and native prompt without touching Git or Docker.
  const { DevManager } = require('../dist/runtime/main/dev')
  const deployments = [], warnings = [], builds = []
  let confirmStartup
  const startup = new Promise(resolve => { confirmStartup = resolve })
  require('../dist/runtime/runtime/group-git').requireIntegrated = async () => {}
  DevManager.prototype.run = async (plan, input) => {
    if (input.action === 'build') builds.push(input)
    if (input.action === 'deploy') {
      deployments.push(input)
      await startup
    }
    return { ...input, preview: 'smoke-' + deployments.length, label: '빌드', checks: [], retained: [{ name: 'db' }],
      prepared: !!builds.length, services: plan.dev.services.map(({ name }) => ({
        name, change: deployments.length ? 'same' : 'unknown', health: 'running',
      })) }
  }
  dialog.showMessageBox = async (parent, options) => {
    warnings.push(options)
    return { response: warnings.length === 1 ? options.cancelId : 0 }
  }
  const worktree = join(dir, 'preview')
  const draft = await request('plan.update', { taskId, plan: { ...preview,
    tests: [...preview.tests, { ...preview.tests[0], id: 'title', name: 'Title', type: 'Unit', level: 'unit' }],
    phases: [{ id: 'build', title: 'Build', dependsOn: [] }],
    groups: [{ id: 'api', title: 'API', phaseIds: ['build'], repository: dir, worktree, branch: 'dev', base: 'main' }],
    dev: { project: 'example', composeFile: join(dir, 'compose.yml'), services: ['api', 'worker'].map(name => ({ name, worktree })) },
  } })
  await until("document.querySelector('.attention-row')?.textContent.includes('계획 검토 · Rev.')")
  const built = await request('plan.phaseStatus', { taskId, phaseId: 'build', status: 'completed', revision: draft.revision })
  const deploy = "document.querySelector('.dev-actions .primary-button:not(:disabled)')"
  await until("document.querySelector('.dev-panel')?.textContent.includes('미실행 · Flow')")
  assert.equal(await read(deploy), null)
  assert.equal(warnings.length, 0)
  await read("[...document.querySelectorAll('.dev-panel button')].find(b => b.textContent.includes('이미지 빌드')).click()")
  await until(deploy + "?.textContent.includes('(2)')")
  assert.equal(builds.length, 1)
  assert.equal(await read("document.querySelectorAll('.dev-panel article input').length"), 0)
  await read(deploy + '.click()')
  await until("document.querySelector('.dev-panel')?.textContent.includes('배포를 취소했어요.')")
  assert.equal(deployments.length, 0)
  assert.match(warnings[0].detail, /미실행 · Flow/)
  assert.match(warnings[0].detail, /단위 · 미실행 · Title/)
  assert.equal(warnings[0].buttons[0], '그래도 배포하기')
  assert.equal(warnings[0].cancelId, warnings[0].defaultId)
  assert.equal(warnings[0].buttons[warnings[0].defaultId], '취소')
  await read(deploy + '.click()')
  await until("document.querySelector('.dev-actions .primary-button:disabled')?.textContent === '배포 중'")
  confirmStartup()
  await until(deploy + "?.textContent === '재배포'")
  assert.equal(warnings.length, 2)
  assert.equal(deployments.length, 1)
  assert.equal(deployments[0].initial, undefined)
  await read(deploy + '.click()')
  await until(deploy + "?.textContent === '재배포'")
  assert.equal(warnings.length, 3)
  assert.equal(deployments.length, 2)
  assert.equal(builds.length, 1)
  // Return to a completed implementation with mixed verification results.
  const confirmed = await request('plan.confirm', { taskId, revision: built.revision })
  await read(`document.querySelector('[title="Terminal view"]').click()`)
  await until("document.querySelector('.resume-checks')?.textContent.includes('미실행 2')")
  for (const [testId, status] of [['flow', 'passed'], ['title', 'failed']]) {
    await request('test.record', { planTaskId: taskId, revision: confirmed.revision, testId, status,
      since: (await request('work.show', { taskId })).cursor, source: 'reported', cwd: dir })
  }
  await request('work.add', { taskId, sessionId, kind: 'progress', summary: '로그인 후 화면 전환은 통과했어요. 제목 검증이 실패했어요.', next: '제목이 바뀌는 시점 확인' })
  await until("document.querySelector('.stage-summary')?.textContent.includes('실패 1건 확인') && !!document.querySelector('.attention-empty')")
  await until("document.querySelector('.resume-note')?.textContent.includes('로그인 후 화면 전환')")
  assert.equal(await read("document.querySelector('.resume-checkpoint').textContent.includes('지난 확인 이후')"), true)
  await read("document.querySelector('.resume-checks button[title]').click()")
  await until("document.querySelectorAll('.check-detail').length === 1 && document.querySelector('.check-detail')?.textContent.includes('Title')")
  await read("document.querySelector('.test-results button[aria-pressed=true]').click()")
  await until("document.querySelectorAll('.check-detail').length === 2")
  await read('window.munni.terminal.kill(' + JSON.stringify(after.sessions[0].id) + ')')
  await until("!!document.querySelector('.workspace-empty .primary-button:not(:disabled)')")
  // The CLI and hook fixture reads the provider from the first word of the login command.
  const previousManaged = process.env.MUNNI_CODEX_MANAGED
  try {
    process.env.MUNNI_CODEX_MANAGED = '0'
    await require('./helpers/quick-session.cjs')(win, read, until)
  } finally {
    if (previousManaged === undefined) delete process.env.MUNNI_CODEX_MANAGED
    else process.env.MUNNI_CODEX_MANAGED = previousManaged
  }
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
