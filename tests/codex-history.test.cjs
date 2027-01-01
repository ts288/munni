const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { PassThrough, Writable } = require('node:stream')
const { mkdtempSync, writeFileSync, existsSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { setImmediate: flush } = require('node:timers/promises')
const { createTerminalServer } = require('../dist/runtime/server/service')
const { HistoryClient, readHistory } = require('../dist/runtime/server/chat-history')
const { QuickChat } = require('../dist/runtime/server/quick-chat')
const { withPrediction } = require('../dist/runtime/main/draft-predictor')
const { verifyIsolation } = require('../dist/runtime/runtime/codex-app')

const first = '019b0000-0000-7000-8000-000000000001'
const second = '019b0000-0000-7000-8000-000000000002'
const signal = () => new AbortController().signal

// Control only the child pipes. Exercise the actual handshake, framing, pending
// requests and process ownership without consulting a developer's Codex home.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'munni-history-'))
  const previous = { PATH: process.env.PATH, MUNNI_RUNTIME_DIR: process.env.MUNNI_RUNTIME_DIR }
  writeFileSync(join(dir, 'codex'), '', { mode: 0o700 })
  process.env.PATH = process.env.MUNNI_RUNTIME_DIR = dir
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })
  const children = []
  t.mock.method(require('node:child_process'), 'spawn', (command, args, options) => {
    assert.equal(command, 'codex')
    assert.deepEqual(args.slice(0, 2), ['app-server', '--stdio'])
    const sent = []
    const child = Object.assign(new EventEmitter(), {
      cwd: options.cwd, args, sent, stdout: new PassThrough(), stderr: new PassThrough(),
      stdin: new Writable({
        write(data, encoding, done) {
          sent.push(JSON.parse(data.toString()))
          done()
        },
      }),
      reply(request, result) {
        this.stdout.write(JSON.stringify({ id: request.id, result }) + '\n')
      },
      async initialize() {
        assert.deepEqual(sent.map(r => r.method), ['initialize'])
        this.reply(sent[0], {})
        await flush()
        assert.equal(sent[1].method, 'initialized')
      },
    })
    children.push(child)
    return child
  })
  return { children, dir }
}

function turn(id, text) {
  return { id, status: 'completed', items: [
    { id: 'u', type: 'userMessage', content: [{ type: 'text', text: '질문' }] },
    { id: 'tool', type: 'mcpToolCall', result: { text: 'one\u2028two\u2029three' } },
    { id: 'a', type: 'agentMessage', phase: 'final_answer', text },
  ] }
}

test('u-history: listening alone does not start a separate history server', async t => {
  const { children, dir } = fixture(t)
  const service = createTerminalServer(dir)
  t.after(() => service.shutdown())
  service.server.emit('listening')
  assert.equal(children.length, 0)
  service.shutdown()
  assert.equal(children.length, 0)
})

test('u-history: ordinary and quick windows share one connection, including paged, out-of-order and Unicode replies', async t => {
  const { children } = fixture(t)
  const target = sessionId => ({ sessionId, paneId: sessionId, tabId: 'tab' })
  const caller = sessionId => ({
    ...target(sessionId), provider: 'codex', conversationId: sessionId === 'quick' ? second : first,
  })
  const sessions = {
    info: id => ({ quick: id === 'quick', processStatus: 'running' }),
    foreground: () => 'codex', quickStart() {}, quickState: () => 'ready',
  }
  const chat = new QuickChat(sessions, { current: target }, { caller }, () => {})
  t.after(() => chat.dispose())
  chat.start()
  chat.bind(caller('ordinary'))
  chat.bind(caller('quick'))
  const child = children[0]
  await child.initialize()
  const [, , a, b] = child.sent
  assert.deepEqual([a.params.threadId, b.params.threadId], [first, second])
  const text = '한글\u2028문장\u2029끝'
  const body = Buffer.from(JSON.stringify({ id: b.id, result: { data: [turn('b', text)] } }) + '\r\n' +
    JSON.stringify({ id: a.id, result: { data: [turn('a', 'new')], nextCursor: 'older' } }) + '\n')
  const split = body.indexOf('한글') + 1
  child.stdout.write(body.subarray(0, split))
  child.stdout.write(body.subarray(split))
  await flush()
  assert.equal(child.sent[4].params.cursor, 'older')
  assert.equal(child.sent[4].params.threadId, first)
  child.reply(child.sent[4], { data: [turn('old', 'old')] })
  await flush()
  const quick = chat.show(target('quick'))
  assert.equal(quick.messages.at(-1).text, text)
  assert.deepEqual(chat.show(target('quick'), true).messages, quick.messages)
  assert.deepEqual(chat.show(target('ordinary'), true).messages.map(m => m.text), ['질문', 'old', '질문', 'new'])
  assert.equal(children.length, 1)
  assert.deepEqual(child.sent.slice(2).map(r => r.method), Array(3).fill('thread/turns/list'))
})

test('chat confirms only the new matching Codex item and merges one turn through Stop', async t => {
  const { children } = fixture(t)
  const pane = { sessionId: 's', tabId: 't', paneId: 'p' }
  const agent = { ...pane, provider: 'codex', conversationId: first, source: 'resume' }
  const writes = []
  const sessions = {
    info: () => ({ processStatus: 'running' }), foreground: () => 'codex',
    quickStart() {}, quickState: () => 'ready',
    write(id, data) { writes.push(data); chat.input(id) },
  }
  const chat = new QuickChat(sessions, { current: () => pane }, { caller: () => agent }, () => {})
  t.after(() => chat.dispose())
  const read = () => chat.show(pane, true)
  chat.bind(agent)
  const child = children[0]
  await child.initialize()
  const baseline = turn('baseline', '이전 답변')
  assert.equal(child.sent.at(-1).params.limit, 20)
  child.reply(child.sent.at(-1), { data: [baseline] })
  await flush()
  const { conversation } = read()
  const reply = async latest => {
    await flush()
    const request = child.sent.at(-1)
    assert.equal(request.params.limit, 1)
    assert.equal(request.params.cursor, undefined)
    child.reply(request, { data: [latest], nextCursor: 'must-not-fetch' })
    await flush()
    assert.equal(child.sent.at(-1), request)
    return read()
  }
  chat.send({ ...pane, conversation, text: '질문', sendId: 'new' }, true)
  assert.equal((await reply(baseline)).pending, true)
  const different = turn('other', '다른 답변')
  different.items[0].content[0].text = '다른 질문'
  chat.bind(agent)
  assert.equal((await reply(different)).submitted, undefined)
  const current = turn('actual', '새 답변')
  const running = { ...current, status: 'inProgress', items: current.items.slice(0, 1) }
  chat.bind(agent)
  const confirmed = await reply(running)
  assert.equal(confirmed.submitted, 'new')
  assert.equal(confirmed.pending, false)
  assert.deepEqual(confirmed.messages.map(m => m.text), ['질문', '이전 답변', '질문'])
  for (const partial of [{ ...running, items: [] }, baseline]) {
    chat.bind(agent)
    assert.deepEqual((await reply(partial)).messages, confirmed.messages)
  }
  chat.signal({ ...agent, signal: 'stop', turnId: current.id })
  const done = await reply(current)
  assert.equal(done.complete.turnId, current.id)
  assert.deepEqual(done.messages.map(m => m.text), ['질문', '이전 답변', '질문', '새 답변'])
  assert.equal(writes.length, 1)
})

test('late, cancelled and failed requests cannot affect another read or a private prediction', async t => {
  const { children } = fixture(t)
  const client = new HistoryClient()
  t.after(() => client.dispose())
  const ctrl = new AbortController()
  const cancelled = readHistory(first, ctrl.signal, client)
  const failed = readHistory(first, signal(), client)
  const active = readHistory(second, signal(), client, true)
  const child = children[0]
  await child.initialize()
  const [, , a, b, c] = child.sent
  assert.equal(c.params.limit, 1)
  ctrl.abort()
  await assert.rejects(cancelled, { diagnostic: { reason: 'cancelled', stage: 'thread/turns/list' } })
  child.reply(a, { data: [turn('stale', 'stale')] })
  child.stdout.write(JSON.stringify({ id: b.id, error: { code: -32602, message: 'invalid params' } }) + '\n')
  await assert.rejects(failed, e => e.diagnostic.rpcCode === -32602)

  const prediction = withPrediction(rpc => rpc.cwd, signal())
  await children[1].initialize()
  const cwd = await prediction
  assert.notEqual(cwd, child.cwd)
  assert.equal(existsSync(cwd), false)
  assert.equal(children[1].stdin.destroyed, true)
  assert.equal(child.stdin.destroyed, false)
  child.reply(c, { data: [turn('live', 'live')] })
  assert.equal((await active).latest, 'live')
  assert.equal(children.length, 2)
  assert.deepEqual(child.args.filter(arg => arg.startsWith('mcp_servers')), ['mcp_servers={}'])
  assert.deepEqual(children[1].args.filter(arg => arg.startsWith('mcp_servers')), [
    'mcp_servers={node_repl={enabled=false,command=""}}',
  ])
})

test('prediction accepts only an explicitly disabled, inactive node_repl status', async () => {
  const disabled = { node_repl: { enabled: false } }
  const idle = {
    name: 'node_repl', runtimeStatus: null, serverInfo: null, serverCapabilities: null,
    tools: {}, toolsError: null, resources: [], resourceTemplates: [],
  }
  const check = (servers, data, nextCursor = null) => verifyIsolation({
    async request(method) {
      if (method === 'config/read') return { config: {
        agents: { max_depth: 0 }, features: new Proxy({}, { get: () => false }),
        web_search: 'disabled', mcp_servers: servers,
      } }
      assert.equal(method, 'mcpServerStatus/list')
      return { data, nextCursor }
    },
  })
  assert.equal(await check(disabled, [idle]), true)
  assert.equal(await check(disabled, []), true)
  assert.equal(await check({}, [idle]), false)
  assert.equal(await check({ node_repl: { enabled: true } }, []), false)
  assert.equal(await check({ ...disabled, other: { enabled: true } }, [idle]), false)
  assert.equal(await check(disabled, [idle, { ...idle, name: 'other' }]), false)
  assert.equal(await check(disabled, [idle], 'more'), false)
  for (const change of [
    { name: 'other' }, { runtimeStatus: 'ready' }, { serverInfo: {} }, { serverCapabilities: {} },
    { tools: null }, { tools: [] }, { resources: null }, { resourceTemplates: null },
    { tools: { js: {} } }, { toolsError: 'failed' }, { resources: [{}] }, { resourceTemplates: [{}] },
  ]) assert.equal(await check(disabled, [{ ...idle, ...change }]), false)
})

test('an exited server is replaced once on demand and shutdown prevents late relaunch', async t => {
  const { children } = fixture(t)
  const client = new HistoryClient()
  t.after(() => client.dispose())
  const pending = readHistory(first, signal(), client)
  await children[0].initialize()
  children[0].emit('close', 7, null)
  await assert.rejects(pending, e => e.diagnostic.exitCode === 7)
  const next = readHistory(first, signal(), client)
  const other = readHistory(second, signal(), client)
  await children[1].initialize()
  children[1].reply(children[1].sent[2], { data: [turn('updated', 'updated')] })
  assert.equal((await next).latest, 'updated')
  client.dispose()
  await assert.rejects(other, e => e.diagnostic.reason === 'cancelled')
  await assert.rejects(readHistory(first, signal(), client))
  assert.equal(children.length, 2)
})

test('a standalone question reply shows only the assistant answer live and after resume', async t => {
  const { projectTurns } = require('../dist/runtime/server/chat-history')
  const pane = { sessionId: 's', tabId: 'tab', paneId: 'p' }
  const agent = { ...pane, provider: 'codex', conversationId: first, source: 'resume' }
  const sessions = {
    info: () => ({ quick: true, processStatus: 'running' }), foreground: () => 'codex',
    quickStart() {}, quickState: () => 'ready', codexSuspended: () => false,
  }
  const member = { ...pane, generation: 1, threadId: first }
  let emit
  let page = []
  const runtime = {
    session: () => member,
    subscribe(_, listener) {
      emit = (method, params) => listener({ method, params: { ...params, threadId: first } })
      return () => {}
    },
    request: async () => ({ data: page }),
  }
  const chat = new QuickChat(sessions, { current: () => pane }, { caller: () => agent }, () => {}, runtime)
  t.after(() => chat.dispose())
  chat.bind(agent)
  await flush()
  const text = '<send_user_message_question_reply>\n[{"answer":"private","question":"Q","questionItemId":"secret"}]\n</send_user_message_question_reply>'
  const reply = { id: 'reply', type: 'userMessage', clientId: 'private-id', content: [{ type: 'text', text }] }
  const answer = { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: '선택을 반영했어요.' }
  const turnId = 'follow-up'
  const done = { id: turnId, status: 'completed', items: [reply, answer] }
  const check = () => {
    const snapshot = chat.show(pane)
    assert.deepEqual(snapshot.messages.map(m => [m.role, m.text]), [['assistant', answer.text]])
    assert.equal(snapshot.complete, undefined)
    assert.doesNotMatch(JSON.stringify(snapshot), /private|secret|question_reply/)
  }
  emit('turn/started', { turn: { id: turnId, status: 'inProgress', items: [] } })
  emit('item/completed', { turnId, item: reply })
  assert.deepEqual(chat.show(pane).messages, [])
  emit('item/completed', { turnId, item: answer })
  check()
  assert.equal(await chat.recordingTurn(pane.sessionId, first), undefined)
  emit('turn/completed', { turn: done })
  check()
  chat.remove(pane.sessionId)
  page = [done]
  chat.bind(agent)
  await flush()
  check()
  assert.equal(projectTurns(page).direct, false)
  assert.equal(projectTurns(page).complete, undefined)
  assert.deepEqual(projectTurns(page).messages, chat.show(pane).messages)

  const prompt = { id: 'q', type: 'userMessage', content: [{ type: 'text', text: '원래 질문' }] }
  const steer = { id: 'active', status: 'completed', items: [prompt, reply, answer] }
  emit('turn/completed', { turn: steer })
  assert.deepEqual(chat.show(pane).messages.map(m => m.text), [answer.text, '원래 질문', answer.text])
  assert.deepEqual(projectTurns([steer]).messages.map(m => m.text), ['원래 질문', answer.text])
  const internal = { ...prompt, content: [{ type: 'text', text: '<munni worker-reports="batch">내부 보고' }] }
  assert.deepEqual(projectTurns([{ ...steer, items: [internal, reply, answer] }]).messages, [])
})

test('u-history: both views share live items through delayed pages, tab switches and replacement', async t => {
  const { children } = fixture(t)
  const pane = { sessionId: 's', tabId: 'tab', paneId: 'p' }
  const agent = { ...pane, provider: 'codex', conversationId: first, source: 'resume' }
  const sessions = {
    info: () => ({ quick: true, processStatus: 'running' }), foreground: () => 'codex',
    quickStart() {}, quickState: () => 'ready', codexSuspended: () => false,
  }
  let member = { ...pane, generation: 1, threadId: first }
  const reads = [], listeners = [], released = []
  const runtime = {
    session: () => member,
    subscribe(owner, fn) {
      listeners.push(fn)
      return () => released.push(owner.generation)
    },
    request(owner, method, params) {
      assert.equal(method, 'thread/turns/list')
      assert.equal(params.threadId, owner.threadId)
      const page = Promise.withResolvers()
      reads.push(page)
      return page.promise
    },
  }
  const chat = new QuickChat(sessions, { current: () => pane }, { caller: () => agent }, () => {}, runtime)
  t.after(() => chat.dispose())
  const show = main => chat.show(pane, main, true)
  chat.bind(agent)
  const token = show(true).conversation
  assert.equal(show(false).conversation, token)
  const event = (method, params, threadId = first) => listeners[0]({ method, params: { threadId, ...params } })
  const notice = turn('notice', '내부 답변')
  notice.items[0].content[0].text = '<munni worker-reports="batch">내부 알림'
  event('turn/completed', { turn: notice })
  event('turn/completed', { turn: turn('elsewhere', '다른 작업자') }, second)
  const done = turn('latest', '최종 답변')
  const start = { ...done, status: 'inProgress', items: done.items.slice(0, 1) }
  event('turn/started', { turn: start })
  const item = done.items.at(-1)
  event('item/started', { turnId: done.id, item: { ...item, text: '' } })
  event('item/agentMessage/delta', { turnId: done.id, itemId: item.id, delta: '조각' })
  await new Promise(resolve => setTimeout(resolve, 50))
  const anchor = show(false).messages.at(-1)
  assert.equal(anchor.text, '조각')
  assert.equal(await chat.recordingTurn('s', first), done.id)
  event('item/completed', { turnId: done.id, item })
  event('turn/completed', { turn: { ...done, items: [] } })
  const version = show(true).complete.version
  const internal = turn('hidden', '계획 답변')
  internal.items[0].content[0].text = 'Munni 구현 위임 · test'
  reads[0].resolve({ data: [start, notice, internal, turn('older', '이전 답변')] })
  await flush()
  chat.bind(agent)
  event('turn/started', { turn: start })
  event('item/agentMessage/delta', { turnId: done.id, itemId: item.id, delta: '중복' })
  event('turn/completed', { turn: done })
  chat.input('s')
  chat.signal({ ...agent, signal: 'interrupt', turnId: 'older' })
  for (const main of [true, false, true]) {
    const result = show(main)
    assert.equal(result.conversation, token)
    assert.deepEqual(result.messages.map(m => m.text), ['질문', '이전 답변', '질문', '최종 답변'])
    assert.equal(result.complete.version, version)
    assert.equal(result.messages.find(m => m.turnId === anchor.turnId && m.itemId === anchor.itemId).confirmed, true)
  }
  assert.equal(await chat.recordingTurn('s', first), undefined)
  assert.equal(reads.length, 1)
  assert.equal(listeners.length, 1)
  member = { ...member, generation: 2 }
  chat.bind(agent)
  assert.notEqual(show(true).conversation, token)
  assert.deepEqual(released, [1])
  event('turn/completed', { turn: turn('late', '늦은 이전 세대') })
  reads[1].resolve({ data: [turn('new', '복구한 답변')] })
  await flush()
  assert.deepEqual(show(false).messages.map(m => m.text), ['질문', '복구한 답변'])
  assert.equal(children.length, 0)
  chat.dispose()
  assert.deepEqual(released, [1, 2])
})
