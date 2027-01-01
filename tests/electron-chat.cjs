// Run the production IPC and views on a private server with synthetic Codex history and a fake generator.
const assert = require('node:assert/strict')
const pty = require('node-pty')
const { once } = require('node:events')
const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

const { app, dialog } = require('electron')
const { request } = require('../dist/runtime/cli/common')
const { createTerminalServer } = require('../dist/runtime/server/service')
const history = require('../dist/runtime/server/chat-history')
const { runtimePaths } = require('../dist/runtime/runtime/paths')

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'munni-chat-')))
const cwd = join(dir, 'editor')
mkdirSync(cwd)
Object.assign(process.env, { MUNNI_RUNTIME_DIR: dir, HOME: dir, CODEX_HOME: dir, SHELL: '/bin/sh' })
for (const key of Object.keys(process.env))
  if (key.startsWith('GIT_') || ['CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID'].includes(key)) delete process.env[key]
app.setPath('userData', dir)
app.setPath('sessionData', dir)
// Do not deliver test notifications to the user's desktop.
require('../dist/runtime/main/notifications').TerminalNotifications.prototype.receive = () => {}
// The test supplies every turn locally, so no Codex app-server is needed.
history.HistoryClient.prototype.start = async () => {}
const service = createTerminalServer(dir)
const terminalExits = []
service.server.listen(runtimePaths().socket)
dialog.showMessageBoxSync = (...args) => args.at(-1).cancelId
async function test() {
  const predictor = require('../dist/runtime/main/draft-predictor')
  const calls = []
  const prediction = Promise.withResolvers()
  predictor.predict = async (job) => {
    calls.push(job)
    await prediction.promise
    return {
      resume: { focus: '한글', summary: '두 입력을 분리해요.', remaining: null, sourceIds: ['t1'] },
      prediction: { intent: '다음 행동', suffix: ' 이어서', nextMessage: null },
    }
  }
  const created = once(app, 'browser-window-created')
  require('../dist/runtime/main/index')
  const [, win] = await created
  const web = win.webContents
  await once(web, 'did-finish-load')
  const read = (code) =>
    web.executeJavaScript(code).catch((e) => {
      throw new Error(code, { cause: e })
    })
  const el = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const click = async (selector) => {
    await until('!!' + el(selector))
    await read(el(selector) + '.click()')
  }
  async function until(condition) {
    for (let i = 0; i < 160; i++) {
      if (await read(condition)) return
      await delay(35)
    }
    throw Error('Timeout ' + condition + ' ' + (await read('document.body.innerText.slice(-850)')))
  }
  async function capture(name) {
    if (!process.env.MUNNI_SCREENSHOTS) return
    await delay(200)
    const image = await web.capturePage()
    writeFileSync(
      join(process.env.MUNNI_SCREENSHOTS, name + '.png'),
      image.resize({ width: win.getContentSize()[0] }).toPNG()
    )
  }
  await until('!!document.querySelector(".workspace-empty .primary-button:enabled")')

  const turns = [
    {
      id: 'actual-turn',
      status: 'completed',
      items: [
        { id: 'one', type: 'userMessage', content: [{ type: 'text', text: '한글' }] },
        { id: 'log', type: 'commandExecution', command: 'hidden' },
        { id: 'two', type: 'agentMessage', phase: 'final_answer', text: '두 입력을 분리해요.\n\n'.repeat(80) },
      ],
    },
  ]
  history.readHistory = async (_id, _signal, _client, latestOnly) =>
    history.projectTurns(latestOnly ? turns.slice(0, 1) : turns)
  const spawn = pty.spawn
  const writes = []
  const outputs = []
  pty.spawn = (_shell, _args, options) => {
    const tty = spawn('/bin/sh', ['-c', "printf '› '; read ignored"], options)
    terminalExits.push(new Promise(resolve => tty.onExit(resolve)))
    Object.defineProperty(tty, 'process', { get: () => 'codex' })
    const onData = tty.onData.bind(tty)
    Object.defineProperty(tty, 'onData', { value: fn => {
      outputs.push(fn)
      return onData(fn)
    } })
    tty.write = (data) => writes.push(data)
    return tty
  }
  const task = await request('task.create', { title: '채팅 화면 개선', projectId: cwd })
  const taskId = task.id
  const pane = await request('tab.create', { taskId })
  const agent = { provider: 'codex', conversationId: 'fixture-chat' }
  const link = { ...pane, agent }
  // An ordinary foreground CLI has no thread until the first prompt.
  win.show()
  win.focus()
  await until('document.hasFocus() && !!document.querySelector(".chat-modes")')
  await click('.chat-modes button:last-child')
  await until('!!document.querySelector(".quick-composer textarea:not([readonly])")')
  await read('document.querySelector(".quick-composer textarea").focus()')
  const send = '.quick-composer button[aria-label="전송"]'
  const stop = '.quick-composer button[aria-label="정지"]'
  const draft = el('.quick-composer textarea')
  assert.equal(await read(el(send) + '.disabled'), true)
  // Use Chromium's IME, since insertText on its own commits immediately.
  web.debugger.attach()
  const compose = text => web.debugger.sendCommand('Input.imeSetComposition', {
    text, selectionStart: text.length, selectionEnd: text.length,
  })
  await compose('ㅎ')
  await until(draft + '.value === "ㅎ" && !' + el(send) + '.disabled')
  assert.ok(Number(await read('getComputedStyle(' + el(send) + ').opacity')) > 0.7)
  await compose('한글')
  await read(draft + '.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,isComposing:true}))')
  assert.deepEqual(writes, [])
  await capture('first-chat')
  const rect = await read(el(send) + '.getBoundingClientRect().toJSON()')
  for (const type of ['mouseDown', 'mouseUp']) web.sendInputEvent({
    type, button: 'left', clickCount: 1, x: Math.floor(rect.x + rect.width/2), y: Math.floor(rect.y + rect.height/2),
  })
  for (let i = 0; i < 80 && !writes.length; i++) await delay(20)
  web.debugger.detach()
  assert.deepEqual(writes, ['\x1b[200~한글\x1b[201~\r'])
  await until('!!' + el(stop + ':disabled'))
  assert.equal(await read(draft + '.value'), '')
  assert.equal(await read(el('.quick-user.pending') + '.textContent'), '한글')
  writes.length = 0
  await request('agent.bind', { ...pane, ...agent, source: 'startup' })
  await request('agent.signal', { ...pane, ...agent, signal: 'stop', turnId: 'actual-turn' })
  await until('document.querySelector(".quick-composer textarea")?.value === "" && !!document.querySelector(".quick-answer")')
  assert.equal(await read('document.querySelectorAll(".quick-user").length'), 1)
  assert.equal(await read(el('.quick-user') + '.textContent'), '한글')
  assert.equal(await read('document.querySelector(".quick-user.pending")'), null)
  const log = el('.quick-history')
  const scrollTop = () => read(log + '.scrollTop')
  const scrollTo = top => read(`new Promise(resolve => {
    const log = ${log}
    log.scrollTop = ${top}
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(log.scrollTop)))
  })`)
  // Even a first answer that overflows a previously empty chat starts in view.
  assert.ok(await read(log + '.scrollHeight - ' + log + '.clientHeight > 600'))
  assert.equal(await scrollTop(), 0)
  console.log('OK · first long reply stayed at the top')
  const plan = await request('plan.update', {
    link,
    taskId,
    plan: {
      goal: '채팅 화면 개선',
      approach: '초안과 터미널 입력 분리',
      prs: [],
      phases: [{ id: 'chat', title: '대화 전환' }],
      tests: [
        {
          id: 'edit',
          level: 'integration',
          type: 'Integration',
          name: '초안 복원',
          purpose: '내용 유지',
          given: '한글 입력',
          when: '탭 전환',
          then: '복귀',
        },
      ],
    },
  })
  const note = (fields) => request('work.add', { taskId, sessionId: pane.sessionId, link, ...fields })
  for (let i = 0; i < 154; i++) await note({ kind: 'turn', question: '질문 ' + i, summary: '답변 ' + i })
  // A full page from a different session must not hide the latest local reply.
  for (let i = 0; i < 150; i++) await request('work.add', {
    taskId, sessionId: 'another-session', kind: 'turn', question: '다른 질문 ' + i, summary: '다른 답변 ' + i,
  })
  await until('!!document.querySelector(".chat-modes")')
  await read('document.querySelector(".show-details")?.click()')
  win.show()
  win.focus()
  await until('document.hasFocus()')
  await click('.chat-modes button:last-child')
  await until(
    '!!document.querySelector(".quick-answer") && !!document.querySelector(".quick-composer textarea:not([readonly])")'
  )
  assert.equal(await read('document.body.innerText.includes("hidden")'), false)
  await read('document.querySelector(".quick-composer textarea").focus()')
  await web.insertText('ㄱㄱㄱ')
  await until('document.querySelector(".quick-composer textarea").value==="ㄱㄱㄱ"')
  assert.equal(await scrollTo(230), 230)
  await click('.chat-modes button:first-child')
  await until('document.activeElement.classList.contains("vt-input")')
  await web.insertText('ㄴㄴㄴ')
  for (let i = 0; i < 50 && !writes.length; i++) await delay(20)
  assert.ok(writes.join('').includes('ㄴㄴㄴ'))
  await click('.chat-modes button:last-child')
  await until('document.querySelector(".quick-composer textarea")?.value==="ㄱㄱㄱ"')
  assert.equal(await read('document.querySelector(".quick-composer textarea").selectionStart'), 3)
  assert.equal(await scrollTop(), 230)
  assert.equal(await read('document.querySelector(".quick-composer button").disabled'), true)
  await click('.chat-modes button:first-child')
  await until('document.activeElement.classList.contains("vt-input")')
  web.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
  web.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
  await delay(100)
  turns.unshift({ id: 'terminal-turn', status: 'completed', items: [
    { id: 'question', type: 'userMessage', content: [{ type: 'text', text: 'ㄴㄴㄴ' }] },
    { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: '터미널 답변' }
  ] })
  await request('agent.signal', { ...pane, ...agent, signal: 'stop', turnId: 'terminal-turn' })
  await click('.chat-modes button:last-child')
  await until('document.querySelectorAll(".quick-answer").length === 2')
  assert.equal(await scrollTop(), 230, 'reply received in terminal mode')
  console.log('OK · terminal mode and a background reply kept scrollTop at 230')
  await scrollTo('log.scrollHeight')
  await until('document.querySelector(".quick-composer textarea")?.value==="ㄱㄱㄱ"')
  await until('document.querySelector(".activity-panel[data-stage=planning] .turn-question span")?.textContent === "질문 153"')
  await until('!!document.querySelector(".activity-panel[data-stage=planning] .earlier-turns")')
  await click('.earlier-turns')
  await until('document.querySelectorAll(".conversation").length===154')
  const questions = await read('Array.from(document.querySelectorAll(".turn-question span"),e=>e.textContent)')
  assert.equal(new Set(questions).size, 154)
  assert.equal(questions[0], '질문 153')
  await until('document.querySelector(".detail-sidebar").offsetWidth>0')
  await capture('planning')
  assert.equal(calls.length, 0)
  // Enable both options over an already visible answer, without a new turn.
  web.send('settings:open', { quick: { agent: 'codex', position: 'bottom-center' }, codex: { enabled: false } })
  await click('#settings-quick')
  await click('input[aria-describedby="prediction-detail"]')
  await click('.quick-setting label:last-of-type input:enabled')
  await until('!!document.querySelector(".quick-setting label:last-of-type input:checked:enabled")')
  await click('.settings-dialog button[aria-label="설정 닫기"]')
  await until('!document.querySelector(".settings-dialog")')
  await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
  assert.equal(await read('!!document.querySelector(".prediction-toast")'), false)
  const beforeSwitch = await scrollTo('log.scrollHeight - log.clientHeight - 30')
  assert.ok(beforeSwitch > 0)
  const second = await request('tab.create', { cwd })
  await until('document.querySelectorAll(".tabs-section .session-select").length>=2')
  await read('document.querySelectorAll(".tabs-section .session-select")[1].click()')
  await until('document.querySelector(".terminal-pane.is-active")?.dataset.paneId === ' + JSON.stringify(second.paneId))
  const toast = el('.prediction-toast')
  await until(toast + '?.textContent === "예측 동작 중"')
  assert.ok(await read(`(() => {
    const el = ${toast}, r = el.getBoundingClientRect()
    return r.right <= innerWidth && innerWidth - r.right <= 20 && r.bottom <= innerHeight &&
      innerHeight - r.bottom <= 20 && r.height <= 32 && getComputedStyle(el).pointerEvents === 'none'
  })()`))
  await capture('predicting')
  await read('document.querySelector(".tabs-section .session-select").click()')
  await until('document.querySelector(".quick-composer textarea")?.value==="ㄱㄱㄱ"')
  assert.equal(await scrollTop(), beforeSwitch, 'workspace return near the bottom')
  console.log('OK · workspace return kept scrollTop at', beforeSwitch)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].lastTurnId, 'terminal-turn')
  assert.equal(calls[0].draft, 'ㄱㄱㄱ')
  assert.ok(await read('!!' + toast))
  prediction.resolve()
  await until('!' + toast)
  await until('!!document.querySelector(".chat-ghost") && !!document.querySelector(".resume-focus")')
  const key = (keyCode, modifiers = []) => {
    web.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    web.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
  await read('document.querySelector(".quick-composer textarea").focus()')
  await capture('suggestion')
  key('Tab')
  await until('document.querySelector(".quick-composer textarea").value==="ㄱㄱㄱ 이어서"')
  key('Z', [process.platform === 'darwin' ? 'meta' : 'control'])
  await until('document.querySelector(".quick-composer textarea").value==="ㄱㄱㄱ"')
  const confirmed = await request('plan.confirm', { taskId, revision: plan.revision })
  const peer = await request('tab.addPage', { tabId: pane.tabId, name: '검증' })
  const a = await note({ kind: 'approval', summary: '접근 승인 필요' })
  const b = await note({ kind: 'question', summary: '권한 범위 확인' })
  const c = await request('work.add', {
    taskId,
    sessionId: peer.sessionId,
    kind: 'question',
    summary: '검증용 계정 선택',
  })
  await note({ kind: 'change', summary: '대화 전환 추가', next: '초안 복원 확인' })
  await until(
    'document.querySelectorAll(".needs-reply").length === 2 && !!document.querySelector(".activity-panel[data-stage=implementing]")'
  )
  const background = selector => read('getComputedStyle(' + el(selector) + ').backgroundColor')
  const clear = 'rgba(0, 0, 0, 0)'
  const light = await read('getComputedStyle(document.documentElement).colorScheme === "light"')
  const yellow = light ? 'rgb(212, 160, 0)' : 'rgb(246, 206, 85)'
  const red = light ? 'rgb(211, 47, 62)' : 'rgb(255, 101, 109)'
  const green = light ? 'rgb(33, 132, 65)' : 'rgb(96, 206, 131)'
  const checkDot = async (selector, color) => {
    assert.equal(await background(selector), color)
    assert.equal(await read('getComputedStyle(' + el(selector) + ').borderTopWidth'), color === clear ? '1px' : '0px')
  }
  await until('!!' + el('.tabs-section .agent-waiting'))
  await checkDot('.tabs-section .agent-waiting', red)
  await click('.resume-checkpoint button')
  assert.equal((await request('work.show', { taskId })).open.length, 3)
  await capture('implementing')
  for (const n of [a, b, c]) await note({ kind: 'resolution', summary: '확인함', resolves: n.seq })
  await request('plan.phaseStatus', { taskId, phaseId: 'chat', status: 'completed', revision: confirmed.revision })
  await note({
    kind: 'outcome',
    summary: '탭을 전환해도 대화 초안이 남아요.',
    reason: '실사용 확인은 남아 있어요.',
    planId: plan.id,
    planRevision: plan.history.at(-1).revision,
  })
  await note({ kind: 'turn', question: '배포했어?', summary: '배포 전이에요.' })
  await until(
    'document.querySelector(".activity-panel[data-stage=done]")?.innerText.includes("초안이 남아요") && document.querySelector(".turn-answer")?.textContent.includes("배포 전")'
  )
  await capture('done')
  await until('!!' + el(send + ':enabled'))
  const report = (state, output = outputs[0]) => output('\x1b]7501;state=' + state + ':app=codex\x07')
  const peerOutput = outputs.at(-1)
  report('done', peerOutput)
  await until('!!' + el('.tabs-section .agent-done'))
  await checkDot('.tabs-section .agent-done', green)
  const grouping = 'button[aria-label="Group agents by workspace"]'
  await until('!!' + el('.agent-group-toggle .agent-done'))
  assert.equal(await read(el(grouping) + '.getAttribute("aria-pressed")'), 'true')
  assert.equal(await read('document.querySelectorAll(".agent-group-toggle[aria-expanded=true]").length'), 0)
  await checkDot('.agent-group-toggle .agent-done', green)
  await click(grouping)
  await until('!!' + el('.sessions-section > ul'))
  await checkDot('.sessions-section .agent-done', green)
  await checkDot('.sessions-section .agent-idle', clear)
  await click(grouping)
  await click('.agent-group-toggle[aria-expanded=false]')
  await until(el('.agent-group ul') + '?.checkVisibility()')
  await checkDot('.agent-group-toggle .agent-done', green)
  writes.length = 0
  await click(send)
  await until('!!' + el(stop))
  const running = { id: 'running-turn', status: 'inProgress', items: [
    { type: 'userMessage', id: 'question', content: [{ type: 'text', text: 'ㄱㄱㄱ' }] },
  ] }
  turns.unshift(running)
  report('working')
  await until('!!' + el(stop + ':enabled') + ' && ' + draft + '.value === ""')
  await until('!!' + el('.tabs-section .agent-running'))
  await checkDot('.agent-group ul .agent-running', yellow)
  await checkDot('.tabs-section .agent-running', yellow)
  await checkDot('.agent-group-toggle .agent-running', yellow)
  await checkDot('.agent-group ul .agent-done', green)
  report('blocked', peerOutput)
  await until('!!' + el('.tabs-section .agent-waiting'))
  await checkDot('.agent-group ul .agent-waiting', red)
  await checkDot('.tabs-section .agent-waiting', red)
  await checkDot('.agent-group-toggle .agent-waiting', red)
  report('working', peerOutput)
  await until('document.querySelectorAll(".agent-group ul .agent-running").length === 2')
  await checkDot('.tabs-section .agent-running', yellow)
  report('error', peerOutput)
  await until('!!' + el('.agent-group ul .agent-error'))
  await checkDot('.agent-group ul .agent-error', clear)
  await checkDot('.tabs-section .agent-running', yellow)
  report('done', peerOutput)
  await until('!!' + el('.tabs-section .agent-running'))
  await until('document.querySelectorAll(".quick-user").length === 3 && !document.querySelector(".quick-user.pending")')
  const atBottom = await scrollTo('log.scrollHeight')
  const partial = { type: 'agentMessage', id: 'partial', phase: 'partial_answer', text: '첫 문단\n\n'.repeat(40) }
  running.items.push(partial)
  await request('agent.bind', { ...pane, ...agent, source: 'resume' })
  await until('document.querySelectorAll(".quick-answer").length === 3')
  assert.equal(await scrollTop(), atBottom, 'incoming answer at the bottom')
  const nearBottom = await scrollTo('log.scrollHeight - log.clientHeight - 20')
  assert.ok(nearBottom > atBottom)
  partial.text += '다음 문단\n\n'.repeat(40)
  await request('agent.bind', { ...pane, ...agent, source: 'resume' })
  await until('document.querySelector(".quick-history").innerText.includes("다음 문단")')
  assert.equal(await scrollTop(), nearBottom, 'growing answer near the bottom')
  console.log('OK · incoming and growing answer kept scrollTop at', atBottom, 'and', nearBottom)
  await read(draft + '.focus()')
  await web.insertText('다음 질문')
  key('Enter')
  await capture('running')
  await read('const button = ' + el(stop) + '; button.click(); button.click()')
  for (let i = 0; i < 80 && writes.length < 2; i++) await delay(20)
  assert.deepEqual(writes, ['\x1b[200~ㄱㄱㄱ\x1b[201~\r', '\x03'])
  running.status = 'interrupted'
  outputs[0]('\x1b[2J\x1b[H■ Conversation interrupted\r\n› ')
  report('idle')
  await request('agent.signal', { ...pane, ...agent, signal: 'interrupt', turnId: running.id })
  await until('!!' + el(send + ':enabled') + ' && ' + draft + '.value === "다음 질문"')
  await until('!!' + el('.tabs-section .agent-done'))
  await checkDot('.tabs-section .agent-done', green)
  await checkDot('.agent-group-toggle .agent-done', green)
  console.log('OK · sidebar dots show pending requests, running work, unread replies and idle sessions')

  // Opening the map from Chat should temporarily reveal the terminal while preserving the chat draft.
  const branch = (revision, node) => request('work.discuss', { taskId, link, revision, edit: { node } })
  await branch(0, { id: 'goal', parentId: null, title: '채팅 초안 유지', question: '작성 중인 초안을 유지할까?', kind: '목표',
    summary: ['화면 전환 중 작성하던 문장이 사라짐'], details: [] })
  await branch(1, { id: 'choice', parentId: 'goal', title: '전환 시 입력 유지', kind: '결정',
    summary: ['인용해도 입력은 전송하지 않음'], details: [] })
  await click('.activity-panel > details:has(.discussion-path) > summary')
  await click('.discussion-path header button')
  await until('!!document.querySelector(".discussion-map") && !!document.querySelector(".side-slot .terminal-body:not([hidden])")')
  assert.equal(await read('!!document.querySelector(".side-slot .quick-chat")'), false)
  await click('.discussion-node button[aria-pressed=false]')
  await until('!!document.querySelector(".discussion-overlay")')
  assert.ok(await read(`(() => {
    const overlay = document.querySelector('.discussion-overlay').getBoundingClientRect()
    const view = document.querySelector('.discussion-viewport').getBoundingClientRect()
    return overlay.left >= view.left && overlay.right <= view.right && overlay.top >= view.top &&
      overlay.bottom <= view.bottom && overlay.right <= document.querySelector('.side-slot .terminal-body:not([hidden])').getBoundingClientRect().left
  })()`))
  const terminal = '.side-slot .vt-input'
  await read(el(terminal) + '.focus()')
  await web.insertText('작성 중 ')
  for (let i = 0; i < 80 && !writes.join('').includes('작성 중'); i++) await delay(20)
  assert.ok(writes.join('').includes('작성 중'))
  const beforeQuote = writes.length
  await capture('map-terminal')
  await click('.discussion-overlay > .text-action')
  for (let i = 0; i < 80 && writes.length === beforeQuote; i++) await delay(20)
  const quote = writes.slice(beforeQuote).join('').replace(/\x1b\[20[01]~/g, '')
  assert.equal(quote, '작성 중인 초안을 유지할까?')
  await click('.discussion-map > header button:first-child')
  await until('!document.querySelector(".discussion-map")')
  const quoted = '다음 질문'
  await until(draft + '?.value === ' + JSON.stringify(quoted))
  await until('!!document.querySelector(".discussion-focus button")')
  assert.ok(await read('document.querySelector(".discussion-path h3 button").getAttribute("aria-pressed")==="true"'))
  assert.equal((await request('work.show', { taskId })).discussion.currentId, 'choice')
  const afterQuote = writes.length
  console.log('OK · map shows the terminal, quotes just the question without submission and restores chat and local selection')

  // Reopen from Panel with the terminal hidden. A second leaf moves the parent when folded.
  await request('work.discuss', { taskId, link, revision: 2, edit: { currentId: 'choice',
    node: { id: 'other', parentId: 'goal', title: '빈 초안', kind: '검증',
      summary: ['빈 입력에서 인용 확인'], details: [] } } })
  await click('.view-switch [title="Panel view"]')
  await click('[aria-label="Hide terminal sidebar"]')
  await until('document.querySelector(".terminal-stage").hidden')
  await read('document.querySelector(".activity-panel > details:not([open]):has(.discussion-path) > summary")?.click()')
  await click('.discussion-path header button')
  await until('document.querySelectorAll(".discussion-node").length === 3 && !!document.querySelector(".side-slot .terminal-body:not([hidden])")')
  await click('.discussion-map [aria-label="지도 확대"]')
  const foldY = () => read(el('.discussion-fold') + '.getBoundingClientRect().top')
  const anchorY = await foldY()
  await click('.discussion-fold')
  await until('document.querySelectorAll(".discussion-node").length === 1')
  assert.ok(Math.abs(await foldY() - anchorY) < 1, 'fold stays under the pointer')
  assert.ok(await read(el('.discussion-node [aria-pressed=true]') + '?.textContent.includes("채팅 초안 유지")'))
  await click('.discussion-fold')
  await until('document.querySelectorAll(".discussion-node").length === 3')
  assert.ok(Math.abs(await foldY() - anchorY) < 1, 'unfold stays under the pointer')
  await click('.view-switch [title="Terminal view"]')
  await until('!document.querySelector(".discussion-map")')
  await until(draft + '?.value === ' + JSON.stringify(quoted))
  assert.equal(writes.length, afterQuote)
  assert.equal((await request('work.show', { taskId })).discussion.currentId, 'choice')
  console.log('OK · Panel restores the terminal and folding preserves the viewport and conversation')

  // Once history rolls over, the same message no longer has the same scrollTop.
  const longChat = { ...pane, provider: 'codex', conversationId: 'long-chat' }
  const turn = n => ({ id: 'long-' + n, status: 'completed', items: [
    { type: 'userMessage', id: 'q', content: [{ type: 'text', text: '질문 ' + n }] },
    { type: 'agentMessage', id: 'a', phase: 'final_answer', text: '응답 ' + n },
  ] })
  turns.splice(0, turns.length, ...Array.from({ length: 60 }, (_, i) => turn(60 - i)))
  await request('agent.bind', { ...longChat, source: 'startup' })
  await until('document.querySelectorAll(".quick-answer").length === 60')
  assert.ok(await read(log + '.scrollHeight - ' + log + '.clientHeight - ' + log + '.scrollTop < 1'))
  const marker = 'Array.from(log.querySelectorAll(".quick-user")).find(e => e.textContent === "질문 30")'
  const position = () => read(`(() => {
    const log = ${log}
    return ${marker}.getBoundingClientRect().top - log.getBoundingClientRect().top
  })()`)
  await scrollTo('log.scrollTop + ' + await position() + ' + 8')
  const before = await position()
  await click('.chat-modes button:first-child')
  await until('!' + log)
  turns.unshift(turn(61))
  await request('agent.signal', { ...longChat, signal: 'stop', turnId: 'long-61' })
  await click('.chat-modes button:last-child')
  await until(log + '?.innerText.includes("응답 61")')
  assert.equal(await read(el('.quick-user') + '.textContent'), '질문 2')
  assert.ok(Math.abs(await position() - before) < 1, 'same visible message after history rollover')
  console.log('OK · switched conversations and preserved the reading position after history rollover')
  // Supply synthetic cards at the server boundary. The renderer, preload,
  // window ownership checks and desktop-only request method operate normally.
  const { QuickChat } = require('../dist/runtime/server/quick-chat')
  const { show, respond } = QuickChat.prototype
  const pending = Promise.withResolvers()
  const responses = []
  const cards = [
    { ref: 'approval', name: 'API', paneId: peer.paneId, kind: 'command', details: ['pwd'],
      blocking: true, own: false, decisions: ['accept', 'decline'] },
    { ref: 'input', name: 'API', paneId: peer.paneId, kind: 'async', details: [], blocking: false,
      own: false, questions: [{ title: '위치', options: [{ label: '왼쪽' }, { label: '오른쪽' }], free: false },
        { title: '의견', options: [], free: true }] },
  ]
  QuickChat.prototype.show = function (...args) {
    const source = show.apply(this, args)
    return source.threadId === longChat.conversationId ? { ...source, state: 'done', requests: cards } : source
  }
  QuickChat.prototype.respond = async function (input) {
    responses.push(input)
    await pending.promise
    cards.splice(cards.findIndex(card => card.ref === input.ref), 1)
  }
  try {
    const mainDraft = await read(draft + '.value')
    web.send('quick:changed', pane.sessionId)
    await until('document.querySelectorAll(".agent-request").length === 2')
    assert.equal(await read('!!document.querySelector(".quick-status.done")'), false)
    assert.equal(await read('document.querySelectorAll(".quick-history .chat-column .chat-question").length'), 1)
    assert.equal(await read('document.querySelectorAll(".quick-history .chat-column .agent-request").length'), 2)
    assert.equal(await read('!!document.querySelector(".agent-requests")'), false)
    assert.match(await read('document.querySelector(".chat-question").innerText'), /API/)
    assert.match(await read('document.querySelector(".chat-approval").innerText'), /API 에이전트에서 요청[\s\S]*pwd/)
    assert.ok(await read('!!document.querySelector(".quick-history .chat-approval [data-decision=decline]")'))
    assert.ok(Math.abs(await position() - before) < 1)
    await until('document.querySelector(".chat-request-jump")?.textContent.includes("대기 중인 요청")')
    await click('.chat-request-jump')
    await until('(() => { const item = document.querySelector(".chat-approval").getBoundingClientRect(); const log = document.querySelector(".quick-history").getBoundingClientRect(); return item.top >= log.top - 1 && item.top < log.bottom })()')
    await read('document.querySelector(".agent-request input").focus()')
    key('Down')
    await until('document.querySelectorAll(".agent-request input")[1].checked')
    await read('document.querySelector(".agent-request textarea").focus()')
    await web.insertText('화면 유지')
    await until('!!document.querySelector("[data-decision=answer]:enabled")')
    await read('(() => { const b = document.querySelector("[data-decision=answer]"); b.click(); b.click() })()')
    await until('!!document.querySelector(".agent-request[aria-busy=true]")')
    assert.equal(await read('document.querySelector("[data-decision=decline]").disabled'), false)
    await capture('worker-questions')
    // Return to the original paragraph while the reply is pending. Removing
    // the form must not take a reader back to the end of the conversation.
    await scrollTo('log.scrollTop + ' + await position() + ' - (' + before + ')')
    assert.ok(Math.abs(await position() - before) < 1)
    pending.resolve()
    await until('document.querySelectorAll(".agent-request").length === 1')
    assert.equal(responses.length, 1)
    assert.deepEqual(responses[0].answer, { answers: ['오른쪽', '화면 유지'] })
    assert.equal(responses[0].editor, undefined)
    assert.equal(responses[0].ref, 'input')
    await click('[data-decision=decline]')
    await until('!document.querySelector(".agent-request")')
    await until('!!document.querySelector(".quick-status.done")')
    assert.equal(responses[1].ref, 'approval')
    assert.deepEqual(responses[1].answer, { decision: 'decline' })
    assert.equal(await read(draft + '.value'), mainDraft)
    assert.ok(Math.abs(await position() - before) < 1)
  } finally {
    pending.resolve()
    Object.assign(QuickChat.prototype, { show, respond })
  }
  console.log(
    'OK · Korean IME click, Ctrl+C stop, preserved draft, ordinary Codex, presentation, one fork request, Tab/undo, 154 turns, three stages, waiting people, outcome'
  )
}
let done = false
async function finish(error) {
  if (done) return
  done = true
  if (error) console.error(error)
  service.shutdown()
  // Let node-pty finish its native callbacks before Electron tears down Node.
  const exited = await Promise.race([Promise.all(terminalExits), delay(5000, null)])
  if (!exited) console.error('Timed out waiting for test terminals to exit')
  rmSync(dir, { recursive: true, force: true })
  app.exit(error || !exited ? 1 : 0)
}
setTimeout(() => finish(Error('Chat test timeout')), 60000).unref()
test().then(() => finish(), finish)
