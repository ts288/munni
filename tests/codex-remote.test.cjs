const test = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { once } = require('node:events')
const { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { delimiter, join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { spawn } = require('node-pty')
const { CodexRuntime } = require('../dist/runtime/server/codex-runtime')
const { remoteArgs } = require('../dist/runtime/cli/codex')
const { codexThreadParams, injectContext } = require('../dist/runtime/server/service')
const { skillCatalog } = require('../dist/runtime/cli/skills')
const { Screen } = require('../dist/runtime/runtime/screen')

// This check requires an installed 0.180.0 CLI. Never use the developer's
// account, config, runtime or provider. Only the two fixed commands below
// can be returned by the loopback Responses fixture.
test('u-remote: a shared App Server delivers approvals, worker instructions and results to the correct threads', {
  skip: !process.argv.includes('--live') && process.env.npm_config_live !== 'true',
  timeout: 35000,
}, async t => {
  const root = realpathSync(mkdtempSync('/tmp/mc-'))
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  const previous = process.env.MUNNI_RUNTIME_DIR
  process.env.MUNNI_RUNTIME_DIR = root
  let tui, provider
  const runtime = new CodexRuntime()
  const screen = new Screen(true)
  const exited = Promise.withResolvers()
  t.after(async () => {
    if (tui) {
      tui.kill()
      await exited.promise
    }
    await runtime.stop()
    screen.dispose()
    provider?.close()
    provider?.closeAllConnections()
    if (previous === undefined) delete process.env.MUNNI_RUNTIME_DIR
    else process.env.MUNNI_RUNTIME_DIR = previous
    rmSync(root, { recursive: true, force: true })
  })
  mkdirSync(join(root, 'tmp'))
  const env = { HOME: root, CODEX_HOME: root, TMPDIR: join(root, 'tmp'), PATH: process.env.PATH, SHELL: '/bin/sh',
    TERM: 'xterm-256color', LANG: 'en_US.UTF-8', NO_PROXY: '127.0.0.1,localhost',
    HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1' }
  const executable = env.PATH.split(delimiter).map(dir => join(dir, 'codex'))
    .find(file => existsSync(file) && !existsSync(join(file, '..', 'zsh/.zshenv')))
  const version = execFileSync(executable, ['--version'], { cwd, env, encoding: 'utf8' }).trim()
  console.log(version)
  assert.match(version, /\b0\.180\.0$/)
  let skills
  let calls = 0
  let shell
  let receivedAnswer = false
  let workerStep = 0
  let workerOutput
  let closingStream
  let disconnected = false
  provider = createServer(async (req, res) => {
    if (!req.url.endsWith('/responses')) return res.writeHead(404).end()
    let body = ''
    for await (const part of req) body += part
    const { input, tools } = JSON.parse(body)
    const tool = input.find(item => item.type === 'function_call_output' && item.call_id === 'call1')
    if (tool) shell = tool.output
    const main = tools?.some(item => item.name === 'exec_command')
    if (main) skills ??= JSON.stringify(input).split('You are running in a verified Munni terminal.').length - 1
    const isWorker = JSON.stringify(input).includes('worker probe')
    const step = main && !isWorker && !input.some(item => item.call_id === 'call2') ? tool ? 2 : 1 : 3
    const response = { id: 'r' + ++calls, status: 'in_progress', output: [] }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = data => res.write('data: ' + JSON.stringify(data) + '\n\n')
    send({ type: 'response.created', response })
    if (isWorker && JSON.stringify(input).includes('close worker probe')) {
      closingStream = res
      res.once('close', () => { disconnected = true })
      return // Hold the turn open until the selected worker is interrupted.
    }
    if (isWorker && tools?.length !== 0) {
      receivedAnswer ||= input.some(item => item.role === 'user' &&
        JSON.stringify(item).includes('send_user_message_question_reply') && JSON.stringify(item).includes('보라'))
      const result = input.find(item => item.type === 'function_call_output' && item.call_id === 'worker-call-1')
      if (result) workerOutput = result.output
      const index = workerStep++
      const item = [
        { name: 'request_user_input_async',
          arguments: JSON.stringify({ questions: [{ title: '색상?', options: ['민트', '보라'] }] }) },
        { name: 'exec_command', arguments: JSON.stringify({ cmd: 'echo munni-remote-probe',
          sandbox_permissions: 'require_escalated', justification: 'Allow munni-remote-probe?' }) },
      ][index]
      if (item) {
        send({ type: 'response.output_item.done', output_index: 0,
          item: { type: 'function_call', id: 'worker-fc-' + index, call_id: 'worker-call-' + index, ...item } })
      }
    } else if (step <= 2) {
      const args = step === 1
        ? { cmd: 'printf "%s/%s/%s" "$MUNNI_SESSION_ID" "$MUNNI_PANE_ID" "$CODEX_THREAD_ID"' }
        : { cmd: 'echo munni-remote-probe', sandbox_permissions: 'require_escalated', justification: 'Allow munni-remote-probe?' }
      const item = { type: 'function_call', id: 'fc' + step, name: 'exec_command', call_id: 'call' + step, arguments: JSON.stringify(args) }
      send({ type: 'response.output_item.done', output_index: 0, item })
    }
    send({ type: 'response.completed', response: { ...response, status: 'completed' } })
    res.end()
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  writeFileSync(join(root, 'config.toml'), [
    'model="gpt-5.4"', 'model_provider="fixture"', 'check_for_update_on_startup=false',
    'approval_policy="on-request"', 'sandbox_mode="workspace-write"', 'analytics.enabled=false',
    'features.memories=false', 'features.apps=false', 'features.plugins=false',
    '[projects."' + cwd + '"]', 'trust_level="trusted"', '[model_providers.fixture]',
    'name="fixture"', 'wire_api="responses"', 'base_url="http://127.0.0.1:' + provider.address().port + '/v1"',
  ].join('\n'))
  screen.resize(130, 45, 8, 16)
  const member = runtime.start('s', { executable, cwd, env })
  const events = []
  runtime.subscribe(member, event => events.push(event))
  const remote = await member.ready
  const extra = join(root, 'extra')
  mkdirSync(extra)
  const params = codexThreadParams({ cwd, mode: 'start', sessionId: 's', paneId: 'p', roots: [extra],
    model: 'gpt-5.4', effort: 'medium', approval: 'on-request', sandbox: 'workspace-write' }, 'tab', 'task')
  const opened = await runtime.openThread(member, 'thread/start', params)
  assert.equal(opened.cwd, cwd)
  assert.ok(opened.runtimeWorkspaceRoots.includes(extra))
  assert.ok(opened.sandbox.writableRoots.includes(extra), 'additional writable root is active')
  assert.equal(opened.model, params.model)
  assert.equal(opened.reasoningEffort, 'medium')
  assert.equal(opened.approvalPolicy, 'on-request')
  assert.equal(opened.thread.turns.length, 0)
  const id = member.threadId
  await injectContext(runtime, member, skillCatalog())
  assert.ok(existsSync(opened.thread.path))
  tui = spawn(executable, remoteArgs(remote, id, []), { cwd, env, cols: 130, rows: 45 })
  let closed = false
  tui.onExit(() => { closed = true; exited.resolve() })
  tui.onData(data => {
    const reply = screen.write(data)
    if (reply) tui.write(reply)
  })
  const page = () => screen.frame().lines.map(row => row.map(run => run.text).join('').trimEnd()).join('\n')
  async function waitFor(check, stage) {
    for (let i = 0; i < 160; i++) {
      if (check(page())) return
      if (closed) break
      await delay(45)
    }
    assert.fail(stage + ' (provider calls ' + calls + ', TUI closed ' + closed + ')' +
      ' events ' + events.slice(-12).map(e => e.method).join(', '))
  }
  await waitFor(text => /›|❯/.test(text), 'composer')
  tui.write('/status')
  await delay(180)
  tui.write('\r')
  await waitFor(text => text.includes('Session status') && text.includes(remote), 'remote socket')
  tui.write('\x1b[C\x1b[C')
  await waitFor(text => text.replace(/\s/g, '').includes(id), 'pre-turn thread ID')
  tui.write('\x1b')
  await delay(250)
  assert.equal(calls, 0)
  console.log('TUI and Munni agree before turn 1')
  await runtime.request(member, 'turn/start', { input: [{ type: 'text', text: 'probe' }] })
  const approval = () => events.find(e => e.method === 'item/commandExecution/requestApproval')
  await waitFor(text => approval() && text.includes('munni-remote-probe') && /yes|approve/i.test(text), 'approval')
  assert.equal(approval().params.threadId, id)
  assert.match(approval().params.command, /munni-remote-probe/)
  assert.equal(skills, 1, 'Munni developer context arrives exactly once')
  assert.ok(shell?.includes('s/p/' + id), 'shell IDs match the subscribed thread')
  console.log('shell IDs verified and same approval visible on both clients')
  await runtime.respond(member, approval(), { decision: 'decline' })
  await waitFor(() => events.some(e => e.method === 'turn/completed'), 'declined command completed')

  // Exercise both directions against the real App Server and a loopback provider.
  const { PlanRouting } = require('../dist/runtime/server/plan-review')
  const { WorkerReports } = require('../dist/runtime/server/worker-reports')
  const { InboxStore } = require('../dist/runtime/server/inbox-store')
  runtime.bindTask(member, 'task')
  const worker = runtime.join('w', member)
  assert.equal(await worker.ready, remote)
  const workerParams = codexThreadParams({ cwd, mode: 'start', sessionId: 'w', paneId: 'wp', roots: [],
    model: 'gpt-6.3-astra', effort: 'high', approval: 'on-request', sandbox: 'workspace-write' }, 'tab', 'child')
  const workerEvents = []
  const { CodexRequests } = require('../dist/runtime/server/codex-requests')
  const requests = new CodexRequests(runtime, (viewer, owner) =>
    viewer === member && owner === worker ? { name: 'worker', paneId: 'wp' } : undefined, () => {}, () => true)
  runtime.subscribe(worker, event => {
    workerEvents.push(event)
    requests.receive(worker, event)
  })
  await runtime.openThread(worker, 'thread/start', workerParams)
  await injectContext(runtime, worker, skillCatalog())
  assert.notEqual(worker.threadId, member.threadId)
  const info = id => ({ id, taskId: id === 's' ? 'task' : 'child', paneId: id === 's' ? 'p' : 'wp', processStatus: 'running' })
  const sessions = { info, list: () => [info('s'), info('w')], quickState: () => 'ready',
    managedCodex: () => true, codexSuspended: () => false }
  const agents = { caller: id => ({ provider: 'codex', conversationId: runtime.session(id).threadId }),
    workerLink: () => ({ taskId: 'child', mainConversationId: id }) }
  const plan = { id: 'plan', taskId: 'task', revision: 1 }
  const routing = new PlanRouting({ show: () => plan }, {}, sessions, agents, runtime)
  routing.bindWorker(worker, 'child', id)
  const task = 'Munni 구현 위임 · worker probe'
  const assigned = await routing.deliver(plan, 'child', worker, task, () => {})
  const cards = () => requests.list(member)
  await waitFor(() => cards().length === 2, 'worker question and approval')
  const question = cards().find(card => card.kind === 'async')
  const command = cards().find(card => card.kind === 'command')
  assert.equal(question.questions[0].title, '색상?')
  assert.equal(command.paneId, question.paneId)
  assert.match(command.details[0], /^(?:\/bin\/(?:ba|z)?sh -lc 'echo munni-remote-probe'|echo munni-remote-probe)$/)
  await requests.respond(member, question.ref, { answers: ['보라'] })
  assert.deepEqual(cards().map(card => card.ref), [command.ref])
  assert.equal(workerOutput, undefined)
  await requests.respond(member, command.ref, { decision: 'accept' })
  await waitFor(() => workerEvents.some(e => e.method === 'turn/completed'), 'worker dispatch completed')
  assert.ok(receivedAnswer, 'the worker received the answer')
  assert.match(workerOutput, /munni-remote-probe/)
  assert.deepEqual(cards(), [])
  console.log('worker received the answer and the separately approved command output')
  assert.equal((await routing.history(worker, text => text === task)).received, assigned)
  const store = new InboxStore(join(root, 'inbox.json'))
  const reports = new WorkerReports(store, sessions, routing)
  t.after(() => reports.stop())
  const receipt = reports.submit({ taskId: 'child', sessionId: 'w', paneId: 'wp',
    agent: agents.caller('w'), key: 'verified', text: 'worker result verified' })
  assert.equal(receipt.created, true)
  await waitFor(() => !store.pendingTasks().size, 'worker report delivered')
  const matches = text => text.startsWith('<munni worker-reports=') && text.includes('worker result verified')
  await waitFor(() => events.filter(e => e.method === 'turn/completed').length >= 2, 'report turn completed')
  assert.ok((await routing.history(member, matches)).received)
  assert.equal((await routing.history(worker, matches)).received, undefined)
  console.log('worker dispatch and return report verified in two threads on one App Server')

  const active = await runtime.request(worker, 'turn/start', { input: [{ type: 'text', text: 'close worker probe' }] })
  await waitFor(() => closingStream && requests.closeState('w')?.turnId === active.turn.id, 'active worker stream')
  assert.equal(disconnected, false)
  await runtime.release(worker, { turnId: active.turn.id })
  await waitFor(() => disconnected, 'selected worker interrupted')
  assert.equal(runtime.owner(worker.threadId), undefined)
  assert.equal(runtime.owner(id), member)
  assert.ok((await routing.history(member, matches)).received)
  console.log('active worker stream stopped and the main still reads its own history')

  // Reuse the isolated PTY and App Server. Exercise both editors without
  // reading or changing any installed terminal's composer.
  const { SessionManager } = require('../dist/runtime/server/session-manager')
  const { QuickChat } = require('../dist/runtime/server/quick-chat')
  const { Chat } = require('../dist/runtime/main/chat')
  const { AgentActivity } = require('../dist/runtime/server/agent-activity')
  const { CodexSwitch } = require('../dist/runtime/server/codex-resume')
  const view = { sessionId: 's', tabId: 'tab', paneId: 'p', mode: 'chat' }
  const manager = new SessionManager(() => {}, undefined, (session, submitted) => {
    if (submitted) server.input(session)
  })
  manager.sessions.set('s', { info: { ...info('s'), cols: 130, rows: 45 }, screen, pty: tui,
    managed: { active: true, switching: new CodexSwitch() }, agent: 'codex',
    activity: new AgentActivity(() => {}), inputVersion: 0, agentVersion: 1 })
  const server = new QuickChat(manager, { current: () => view }, agents, () => {}, runtime)
  const chat = new Chat({ request: (method, params) => {
    if (method === 'chat.read') return Promise.resolve(server.show(params, true))
    assert.equal(method, 'chat.send')
    return server.send(params, true)
  } }, () => ({}), () => true, () => {}, () => {})
  try {
    server.bind({ ...agents.caller('s'), ...view, source: 'resume' })
    chat.view('main', view)
    const read = () => chat.read('main', view)
    const edit = (c, text = c.editor.text) => ({ ...view, conversation: c.conversation, lease: c.lease,
      editor: { ...c.editor, text, start: text.length, end: text.length } })
    const type = data => manager.write('s', data)
    await waitFor(() => ['ready', 'done'].includes(server.show(view, true).state), 'chat composer')
    type('\x1b[200~line-one\nline-two\nline-three\x1b[201~')
    await waitFor(text => text.includes('line-three'), 'multiline terminal draft')
    type('\x1b[D\x1b[D')
    await delay(100)
    chat.edit('main', edit(await read(), 'chat-only'))
    assert.ok(page().includes('line-three'))
    await chat.send('main', edit(await read()))
    const userTexts = () => server.show(view, true).messages.filter(m => m.role === 'user').map(m => m.text)
    await waitFor(text => userTexts().includes('chat-only') && !/line-(one|two|three)/.test(text), 'cleared terminal')
    assert.ok(!userTexts().some(text => text.includes('line-one')))
    await waitFor(() => server.show(view, true).state === 'done', 'next terminal prompt')
    chat.edit('main', edit(await read(), 'discard-chat'))
    type('\x1b[200~terminal-only\x1b[201~')
    await waitFor(text => text.includes('terminal-only'), 'typed terminal input')
    await delay(180)
    assert.equal((await read()).editor.text, 'discard-chat')
    type('\r')
    await waitFor(() => userTexts().some(text => text.includes('terminal-only')), 'terminal submission')
    assert.equal(userTexts().at(-1), 'terminal-only')
    assert.equal((await read()).editor.text, '')
    assert.ok(!userTexts().includes('discard-chat'))
    console.log('both composers discarded only the opposite draft on send')
  } finally {
    chat.dispose()
    server.dispose()
  }
})
