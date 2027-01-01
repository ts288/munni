const { test } = require('node:test')
const assert = require('node:assert/strict')
const { projectTurns } = require('../dist/runtime/server/chat-history')
const turn = (id, q = '질문', a = '답') => ({
  id,
  status: 'completed',
  items: [
    { id: '1', type: 'userMessage', content: [{ type: 'text', text: q }] },
    { id: '2', type: 'reasoning', text: 'secret' },
    { id: '3', type: 'commandExecution', command: 'secret' },
    { id: '4', type: 'agentMessage', phase: 'commentary', text: 'secret' },
    { id: '5', type: 'agentMessage', phase: 'final_answer', text: 'old' },
    { id: '5', type: 'agentMessage', phase: 'final_answer', text: a },
  ],
})
test('thread history preserves identical text across turns but not duplicate pages, tools or delegation', () => {
  const history = projectTurns([turn('b'), turn('b'), turn('x', 'Munni 구현 위임 · test'), turn('a')])
  assert.deepEqual(
    history.messages.map((m) => m.text),
    ['질문', '답', '질문', '답']
  )
  assert.equal(history.complete.turnId, 'b')
  assert.doesNotMatch(JSON.stringify(history), /secret|old/)
  for (const t of [
    turn('x', '<munni something>'),
    turn('x', '<subagent_notification id="1">done</subagent_notification>'),
    { ...turn('x'), status: 'interrupted' },
    { ...turn('x'), status: 'inProgress' },
  ]) {
    assert.equal(projectTurns([t, turn('a')]).complete, undefined)
  }
})

const { Chat } = require('../dist/runtime/main/chat')
const { runFork, draftMode, suggestion, withPrediction } = require('../dist/runtime/main/draft-predictor')
const { codexEnvironment } = require('../dist/runtime/runtime/codex-app')
const { workStage, validateResume } = require('../dist/runtime/shared/context-recovery')
const { setTimeout: delay } = require('node:timers/promises')
const view = { tabId: 'w', paneId: 'p', sessionId: 's', mode: 'chat' }
const other = { ...view, sessionId: 'other' }
const resume = { focus: '질문', summary: '답', remaining: null, sourceIds: ['t1'] }
const completed = projectTurns([turn('actual')])
function fixture(t, runner) {
  const calls = [],
    predictions = [],
    writes = []
  const source = {
    conversation: 'gen',
    state: 'ready',
    threadId: 'thread',
    connected: true,
    taskId: 'root',
    ...completed,
  }
  const work = { rootId: 'root', nodes: [{ id: 'root', planTaskId: 'root' }], events: [], open: [], checks: [] }
  const plan = {
    id: 'plan',
    taskId: 'root',
    status: 'draft',
    history: [{ revision: 1 }],
    workers: [],
    phases: [{ title: 'feature', status: 'pending' }],
    prs: [],
  }
  const settings = { prediction: true, shareDraft: true }
  let focused = 'main'
  const chat = new Chat(
    {
      request: async (method, params) => {
        if (method === 'chat.read') return structuredClone(source)
        if (method === 'work.show') return work
        if (method === 'plan.show') return plan
        if (method === 'chat.send' || method === 'chat.stop') {
          writes.push(params)
          return
        }
        assert.fail(method)
      },
    },
    () => settings,
    (name) => name === focused,
    () => {},
    running => predictions.push(running),
    async (job, signal) => {
      calls.push(job)
      if (runner) return runner(job, signal)
      return {
        resume,
        prediction: { intent: '질문', ...(job.draft ? { suffix: ' 이어서' } : { nextMessage: '다음 질문' }) },
      }
    },
    5
  )
  t.after(() => chat.dispose())
  const read = () => chat.read('main', view)
  const enter = async () => {
    focused = 'main'
    chat.view('main', view)
    return read()
  }
  const seen = () => chat.presented('main', view, source.conversation, source.complete?.version)
  const leave = async (external = false) => {
    if (external) {
      focused = null
      chat.blur('main')
      chat.blur('main')
    } else {
      chat.view('main', other)
      chat.view('main', other)
    }
    await delay(18)
  }
  const edit = (snapshot, text, action) => ({
    ...view,
    lease: snapshot.lease,
    conversation: 'gen',
    action,
    editor: {
      ...snapshot.editor,
      text,
      start: text.length,
      end: text.length,
    },
  })
  return {
    calls,
    predictions,
    writes,
    source,
    work,
    plan,
    settings,
    chat,
    enter,
    seen,
    leave,
    read,
    edit,
    focus: (d) => {
      focused = d
      chat.focus(d)
    },
  }
}
test('prediction indicator follows actual generation, including rejection and cancellation', async t => {
  const pending = Promise.withResolvers()
  const f = fixture(t, () => pending.promise)
  await f.enter()
  await f.leave()
  assert.deepEqual(f.predictions, [])
  await f.enter()
  f.seen()
  await f.leave(true)
  assert.equal(f.chat.predicting, true)
  pending.reject(new Error('generation failed'))
  await delay(0)
  assert.deepEqual(f.predictions, [true, false])
  assert.equal(f.chat.predicting, false)

  const two = Promise.withResolvers()
  const g = fixture(t, () => two.promise)
  await g.enter()
  g.seen()
  await g.leave()
  g.chat.revoke()
  assert.equal(g.chat.predicting, false)
  two.resolve({})
  await delay(0)
  assert.deepEqual(g.predictions, [true, false])
})

test('overlapping predictions keep a single indicator until the last one finishes', async t => {
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const jobs = [first, second]
  const f = fixture(t, () => jobs.shift().promise)
  await f.enter()
  f.seen()
  await f.leave()
  const next = await f.chat.read('main', other)
  f.chat.presented('main', other, next.conversation, next.complete.version)
  await f.enter()
  await delay(0)
  assert.equal(f.calls.length, 2)
  first.resolve({})
  await delay(0)
  assert.equal(f.chat.predicting, true)
  assert.deepEqual(f.predictions, [true])
  second.resolve({})
  await delay(0)
  assert.deepEqual(f.predictions, [true, false])
})

for (const external of [false, true])
  test('no deferred departure, cumulative 0 0 0 0 1 ' + (external ? 'external' : 'other tab'), async (t) => {
    const f = fixture(t),
      counts = []
    delete f.source.complete
    await f.enter()
    await f.leave(external)
    counts.push(f.calls.length)
    Object.assign(f.source, completed)
    await f.read()
    counts.push(f.calls.length)
    await f.enter()
    counts.push(f.calls.length)
    f.seen()
    counts.push(f.calls.length)
    await f.leave(external)
    counts.push(f.calls.length)
    assert.deepEqual(counts, [0, 0, 0, 0, 1])
    assert.equal(f.calls[0].lastTurnId, 'actual')
    assert.equal(f.calls[0].threadId, 'thread')
    assert.equal(f.calls[0].draft, undefined)
    assert.ok(f.calls[0].instruction)
    assert.deepEqual((await f.chat.summary({ ...view, taskId: 'root' })).resume, resume)
    const snapshot = await f.enter()
    assert.equal(snapshot.suggestion.text, '다음 질문')
    f.chat.edit('main', f.edit(snapshot, '', 'shown'))
    f.chat.edit('main', f.edit(snapshot, '한글'))
    assert.equal((await f.read()).previous, '다음 질문')
    await f.leave(external)
    assert.equal(f.calls.length, 2)
    assert.equal(f.calls[1].draft, '한글')
    assert.equal(f.calls[1].instruction, undefined)
    assert.equal((await f.enter()).suggestion.text, ' 이어서')
    f.settings.prediction = false
    f.chat.revoke()
    await f.leave(external)
    assert.equal(f.calls.length, 2)
    assert.equal((await f.enter()).suggestion, undefined)
  })
test('window and terminal handoff shares original editor but not stale edit leases or sends', async (t) => {
  const f = fixture(t)
  const a = await f.enter()
  f.seen()
  f.chat.edit('main', f.edit(a, 'ㄱㄱㄱ'))
  f.chat.view('main', { ...view, mode: 'terminal' })
  f.chat.view('main', view)
  f.chat.blur('main')
  f.chat.view('quick', view)
  f.focus('quick')
  const b = await f.chat.read('quick', view)
  assert.equal(b.editor.text, 'ㄱㄱㄱ')
  assert.equal(b.editor.end, 3)
  assert.throws(() => f.chat.edit('main', f.edit(a, 'bad')))
  const input = f.edit(b, 'ㄱㄱㄱ')
  await f.chat.send('quick', input)
  await assert.rejects(f.chat.send('quick', input))
  assert.equal(f.writes.length, 1)
  const pending = await f.chat.read('quick', view)
  assert.equal(pending.editor.text, '')
  assert.equal(pending.pendingText, 'ㄱㄱㄱ')
  assert.throws(() => f.chat.edit('quick', f.edit(b, '이전 입력')))
  f.chat.edit('quick', f.edit(pending, '새로 작성'))
  f.source.submitted = f.writes[0].sendId
  assert.equal((await f.chat.read('quick', view)).editor.text, '새로 작성')
  await delay(12)
  assert.equal(f.calls.length, 0)
})
test('only the focused chat can interrupt and the next draft stays local', async (t) => {
  const f = fixture(t)
  Object.assign(f.source, { state: 'running', stopVersion: 7, complete: undefined })
  const a = await f.enter()
  f.chat.edit('main', f.edit(a, '다음 질문'))
  const stale = f.edit(await f.read(), '다음 질문')
  f.chat.view('quick', view)
  f.focus('quick')
  const b = await f.chat.read('quick', view)
  await assert.rejects(f.chat.stop('main', stale, 7))
  await f.chat.stop('quick', f.edit(b, '다음 질문'), b.stopVersion)
  assert.deepEqual(f.writes, [{
    sessionId: 's', paneId: 'p', tabId: 'w', main: false, conversation: 'gen', stopVersion: 7,
  }])
  assert.equal((await f.chat.read('quick', view)).editor.text, '다음 질문')
})
test('late draft edit keeps only validated resume, invalidated by content not unrelated cursor', async (t) => {
  let finish
  const f = fixture(
    t,
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  await f.enter()
  f.seen()
  await f.leave()
  f.chat.edit('main', f.edit(await f.enter(), '바뀜'))
  finish({ resume, prediction: { intent: 'a', nextMessage: 'old' } })
  await delay(5)
  assert.equal((await f.read()).suggestion, undefined)
  const summary = async () => (await f.chat.summary({ ...view, taskId: 'root' })).resume
  f.work.cursor = 777
  f.work.events.push({ taskId: 'other', kind: 'progress', seq: 777 })
  assert.deepEqual(await summary(), resume)
  f.plan.history.push({ revision: 2 })
  assert.equal(await summary(), undefined)
})
test('only planning includes resume, no fabricated task, no partial error coupling', async (t) => {
  const f = fixture(t)
  for (const status of ['pending', 'completed', null]) {
    f.plan.status = 'confirmed'
    f.plan.phases[0].status = status
    if (status === null) delete f.source.taskId
    await f.enter()
    f.seen()
    await f.leave()
  }
  assert.deepEqual(
    f.calls.map((j) => j.stage),
    ['confirmed', 'done', 'discussion']
  )
  assert.ok(f.calls.every((j) => !j.instruction))
  assert.equal(validateResume({ ...resume, summary: '초안에만 있는 결정' }, f.calls[0].facts), undefined)
  assert.equal(validateResume({ ...resume, sourceIds: ['no'] }, f.calls[0].facts), undefined)
  assert.equal(suggestion({ intent: 'i', suffix: ' 공백', nextMessage: null }, 'a').text, ' 공백')
  assert.equal(suggestion({ intent: 'i', suffix: 'x', nextMessage: 'mixed' }, 'a'), undefined)
  const editor = { text: 'draft', start: 5, end: 5 }
  for (const [x, terminal, allow] of [
    [editor, true, true],
    [editor, false, false],
    [{ ...editor, start: 0 }, false, true],
    [{ ...editor, composing: true }, false, true],
    [{ text: 'password=123', start: 12, end: 12 }, false, true],
  ]) {
    assert.deepEqual(draftMode(x, terminal, allow), { draft: undefined, reference: true })
  }
  f.plan.workers = [{ taskId: 'w', role: 'worker' }]
  f.plan.phases = []
  assert.equal(workStage(f.work, f.plan), 'confirmed')
  f.plan.confirmedAt = 20
  f.work.nodes[0].lastChangeAt = 10
  assert.equal(workStage(f.work, f.plan), 'confirmed')
  f.work.nodes[0].lastChangeAt = 21
  assert.equal(workStage(f.work, f.plan), 'implementing')
  delete f.work.nodes[0].lastChangeAt
  f.work.nodes[0].implementation = { planId: f.plan.id }
  assert.equal(workStage(f.work, f.plan), 'implementing')
})
test('unseen, replaced or new pending turn cancels eligibility, abort before late application', async (t) => {
  let aborted = false
  const f = fixture(
    t,
    (_, signal) =>
      new Promise((resolve) =>
        signal.addEventListener('abort', () => {
          aborted = true
          resolve({ resume })
        })
      )
  )
  await f.enter()
  await f.leave()
  await f.enter()
  f.seen()
  f.source.complete = undefined
  await f.leave()
  assert.equal(f.calls.length, 0)
  Object.assign(f.source, completed)
  await f.enter()
  f.seen()
  await f.leave()
  f.chat.revoke()
  assert.ok(aborted)
  assert.equal((await f.enter()).suggestion, undefined)
})
test('prediction uses an isolated fork at the confirmed turn without returning its history', async () => {
  assert.deepEqual(
    codexEnvironment({ PATH: 'abc', MUNNI_SESSION_ID: 'bad', CODEX_THREAD_ID: 'bad', MUNNI_PANE_ID: 'bad' }),
    { PATH: 'abc' }
  )
  const calls = []
  const rpc = {
    cwd: '/private/tmp',
    async request(method, p) {
      calls.push([method, p])
      if (method === 'config/read')
        return { config: { agents:{max_depth:0}, features: new Proxy({}, { get: () => false }), web_search: 'disabled' } }
      if (method === 'mcpServerStatus/list') return { data: [] }
      if (method === 'thread/turns/list') return { data: [turn('actual')] }
      if (method === 'thread/fork')
        return {
          thread: {
            id: 'fork',
            ephemeral: true,
            forkedFromId: 'thread',
            status: { type: 'idle' },
            turns: [],
          },
          approvalPolicy: 'never',
          sandbox: { type: 'readOnly', networkAccess: false },
        }
      if (method === 'turn/start') {
        this.onEvent('turn/completed', {
          threadId: 'fork',
          turn: turn('child', 'question', JSON.stringify({ resume })),
        })
        return { turn: { id: 'child' } }
      }
      assert.fail(method)
    },
  }
  const job = { threadId: 'thread', lastTurnId: 'actual', facts: [], stage: 'done' }
  assert.deepEqual((await runFork(rpc, job)).resume, resume)
  await assert.rejects(runFork(rpc, { ...job, lastTurnId: 'wrong' }), /Turn changed/)
  const forks = calls.filter(([m]) => m === 'thread/fork')
  assert.equal(forks.length, 1)
  const fork = forks[0][1]
  assert.equal(fork.threadId, job.threadId)
  assert.equal(fork.lastTurnId, job.lastTurnId)
  assert.equal(fork.ephemeral, true)
  assert.equal(fork.excludeTurns, true)
  const start = calls.filter(([m]) => m === 'turn/start')
  assert.equal(start.length, 1)
  assert.equal(start[0][1].threadId, 'fork')
  assert.deepEqual(start[0][1].environments, [])
  assert.equal(
    calls.some(([m]) => m === 'thread/resume'),
    false
  )
})

test('history logs identify the failed request and retry without exposing CLI or RPC contents', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = require('node:fs')
  const { tmpdir } = require('node:os')
  const { join } = require('node:path')
  const { QuickChat } = require('../dist/runtime/server/quick-chat')
  const dir = mkdtempSync(join(tmpdir(), 'codex-history-'))
  const previous = process.env.PATH
  const agent = { provider: 'codex', conversationId: '09f38fb1-7a90-4f09-8124-67366c3c566b', sessionId: 'abcd1234-private' }
  const output = []
  t.mock.method(console, 'warn', (...args) => output.push(args))
  const target = { ...view, sessionId: agent.sessionId }
  const sessions = {
    info: () => ({ processStatus: 'running' }), foreground: () => 'codex',
    quickStart: () => undefined, quickState: () => 'ready',
  }
  const chat = new QuickChat(sessions, { current: () => target }, { caller: () => agent }, () => {})
  t.after(() => {
    chat.dispose()
    process.env.PATH = previous
    rmSync(dir, { recursive: true, force: true })
  })
  // The child prints untrusted text on both streams. The third attempt succeeds.
  writeFileSync(join(dir, 'codex'), `#!/bin/sh
read init
if [ ! -f "${dir}/first" ]; then
  : > "${dir}/first"
  echo 'Error: Operation not permitted (os error 1) private-token' >&2
  exit 7
fi
echo '{"id":1,"result":{}}'
read initialized
read request
if [ ! -f "${dir}/second" ]; then
  : > "${dir}/second"
  echo '{"id":2,"error":{"code":-32602,"message":"Invalid params: private-prompt","data":{"token":"private-key"}}}'
else
  echo '{"id":2,"result":{"data":[${JSON.stringify(turn('ok'))}]}}'
fi
`, { mode: 0o700 })
  process.env.PATH = dir
  chat.bind(agent)
  for (let i = 0; i < 100 && !chat.show(target, true).messages.length; i++) await delay(40)
  const state = chat.show(target, true)
  assert.equal(state.historyError, false)
  assert.deepEqual(state.messages.map(m => m.text), ['질문', '답'])
  assert.doesNotMatch(JSON.stringify(output), /private|09f38fb1|질문|답|secret/)
  const logs = output.map(([tag, record]) => {
    assert.equal(tag, '[codex-history]')
    const { at, elapsedMs, session, ...details } = JSON.parse(record)
    assert.ok(Date.parse(at) && elapsedMs >= 0)
    assert.equal(session, 'abcd1234')
    return details
  })
  assert.deepEqual(logs, [
    { attempt: 1, stage: 'initialize', reason: 'exit', exitCode: 7, stderr: 'os-error-1' },
    { attempt: 2, stage: 'thread/turns/list', reason: 'rpc', rpcCode: -32602, hint: 'invalid-params' },
  ])
})

test('generation timeout and cancellation reap the private stdio transport', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync, existsSync } = require('node:fs')
  const { tmpdir } = require('node:os')
  const { join } = require('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'codex-timeout-'))
  const previous = process.env.PATH
  t.after(() => {
    process.env.PATH = previous
    rmSync(dir, { recursive: true, force: true })
  })
  writeFileSync(
    join(dir, 'codex'),
    `#!/bin/sh
read line
printf '%s\n' '{"id":1,"result":{}}'
while read line; do :; done
`,
    { mode: 0o700 }
  )
  process.env.PATH = dir
  for (const cancel of [true, false]) {
    const controller = new AbortController()
    let cwd
    await assert.rejects(
      withPrediction(
        async (rpc) => {
          cwd = rpc.cwd
          if (cancel) setTimeout(() => controller.abort(), 5)
          return rpc.request('wait', {})
        },
        controller.signal,
        // Cold process startup can exceed 300 ms during the parallel test suite.
        cancel ? 2000 : 1000
      ),
      { diagnostic: { stage: 'wait', reason: cancel ? 'cancelled' : 'timeout' } }
    )
    assert.ok(cwd)
    assert.equal(existsSync(cwd), false)
  }
})
test('blur captured before completion cannot borrow a late presentation; disconnected generations restore only their own draft', async (t) => {
  const f = fixture(t)
  f.source.conversationRef = 'first'
  const first = await f.enter()
  f.chat.edit('main', f.edit(first, '기존'))
  f.chat.blur('main')
  f.seen()
  f.focus('main')
  await delay(10)
  assert.equal(f.calls.length, 0)
  f.source.conversationRef = 'another'
  f.source.conversation = 'other'
  assert.equal((await f.read()).editor.text, '')
  f.source.conversationRef = 'first'
  f.source.conversation = 'new-connection'
  assert.equal((await f.read()).editor.text, '기존')
  await f.leave()
  assert.equal(f.calls.length, 0)
})
test('malformed prediction leaves the validated resume intact and reference-only terminal requests omit text', async (t) => {
  const f = fixture(t, async () => ({ resume, prediction: { suffix: 'two', nextMessage: 'unexpected', intent: 'i' } }))
  const c = await f.enter()
  f.chat.edit('main', f.edit(c, 'private'))
  const terminal = { ...view, mode: 'terminal' }
  f.chat.view('main', terminal)
  f.chat.presented('main', terminal, 'gen', completed.complete.version)
  await f.leave()
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].draft, undefined)
  assert.deepEqual((await f.chat.summary({ ...view, taskId: 'root' })).resume, resume)
  assert.equal((await f.read()).suggestion, undefined)
})

test('a rejected send restores the text unless a newer draft already exists', async t => {
  for (const typing of [false, true]) {
    const f = fixture(t)
    const result = Promise.withResolvers()
    const original = f.chat.client.request
    f.chat.client.request = (method, params) => method === 'chat.send' ? result.promise : original(method, params)
    const edit = f.edit(await f.enter(), '한글\n질문')
    edit.editor.memo = '복귀 메모'
    f.chat.edit('main', edit)
    const send = f.chat.send('main', f.edit(await f.read(), edit.editor.text))
    const pending = await f.read()
    assert.equal(pending.editor.text, '')
    assert.equal(pending.editor.memo, edit.editor.memo)
    assert.equal(pending.pendingText, edit.editor.text)
    if (typing) f.chat.edit('main', f.edit(pending, '다음 초안'))
    result.reject(new Error('write failed'))
    await assert.rejects(send, /write failed/)
    const after = await f.read()
    assert.equal(after.pendingText, undefined)
    assert.equal(after.editor.text, typing ? '다음 초안' : edit.editor.text)
    assert.equal(after.unsentText, typing ? edit.editor.text : undefined)
    assert.equal(after.editor.memo, edit.editor.memo)
  }
})

test('losing the IPC reply does not offer the sent text for immediate resubmission', async t => {
  const { LostServerReply } = require('../dist/runtime/main/server-client')
  const f = fixture(t)
  const original = f.chat.client.request
  f.chat.client.request = async (method, params) => {
    const result = await original(method, params)
    if (method === 'chat.send') throw new LostServerReply('disconnected')
    return result
  }
  f.chat.edit('main', f.edit(await f.enter(), '접수 확인'))
  await assert.rejects(f.chat.send('main', f.edit(await f.read(), '접수 확인')), /터미널/)
  const lost = await f.read()
  assert.equal(lost.editor.text, '')
  assert.equal(lost.unsentText, '접수 확인')
  f.source.submitted = f.writes[0].sendId
  assert.equal((await f.read()).unsentText, undefined)
  assert.equal(f.writes.length, 1)
})

test('late delivery confirmation clears only the saved message, never the next draft', async t => {
  const f = fixture(t)
  f.chat.edit('main', f.edit(await f.enter(), '전송'))
  await f.chat.send('main', f.edit(await f.read(), '전송'))
  f.chat.edit('main', f.edit(await f.read(), '다음 초안'))
  f.source.unconfirmed = f.writes[0].sendId
  const uncertain = await f.read()
  assert.equal(uncertain.unsentText, '전송')
  assert.throws(() => f.chat.edit('main', f.edit(uncertain, '전송', 'restore')))
  f.source.submitted = f.source.unconfirmed
  f.source.unconfirmed = undefined
  const confirmed = await f.read()
  assert.equal(confirmed.unsentText, undefined)
  assert.equal(confirmed.editor.text, '다음 초안')
  assert.equal(f.writes.length, 1)
})

test('an unrelated submit or reconnect preserves an unconfirmed draft without resending', async (t) => {
  const f = fixture(t)
  f.source.conversationRef = 'same'
  f.chat.edit('main', f.edit(await f.enter(), '채팅 초안'))
  await f.chat.send('main', f.edit(await f.read(), '채팅 초안'))
  f.source.unconfirmed = f.writes[0].sendId
  const snapshot = await f.read()
  assert.equal(snapshot.pending, false)
  assert.equal(snapshot.deliveryUncertain, true)
  assert.equal(snapshot.editor.text, '')
  assert.equal(snapshot.unsentText, '채팅 초안')
  f.chat.edit('main', f.edit(snapshot, snapshot.unsentText, 'restore'))
  const draft = await f.read()
  assert.equal(draft.editor.text, '채팅 초안')
  assert.equal(draft.unsentText, undefined)
  assert.equal(f.writes.length, 1)
  await f.chat.send('main', f.edit(draft, '채팅 초안'))
  f.source.conversation = 'reconnected'
  const restored = await f.read()
  assert.equal(restored.editor.text, '')
  assert.equal(restored.unsentText, '채팅 초안')
  assert.equal(restored.pending, false)
  assert.equal(f.writes.length, 2)
})

test('a history notification during a read cannot strand a pending send or restore an older conversation', async (t) => {
  const f = fixture(t)
  f.chat.edit('main', f.edit(await f.enter(), '첫 전송'))
  await f.chat.send('main', f.edit(await f.read(), '첫 전송'))
  const delayed = Promise.withResolvers()
  const old = structuredClone(f.source)
  const original = f.chat.client.request
  let first = true
  f.chat.client.request = (method, params) => {
    if (method === 'chat.read' && first) {
      first = false
      return delayed.promise
    }
    return original(method, params)
  }
  const pending = f.read()
  f.source.submitted = f.writes[0].sendId
  f.chat.historyChanged(view.sessionId)
  const updated = f.read()
  delayed.resolve(old)
  assert.equal((await updated).pending, false)
  await pending
  assert.equal((await f.read()).editor.text, '')

  const late = Promise.withResolvers()
  f.chat.client.request = (method, params) =>
    method === 'chat.read' && params.recover ? late.promise : original(method, params)
  const opening = f.chat.read('main', view, true)
  f.source.conversation = 'new'
  const fresh = await f.read()
  f.chat.edit('main', { ...f.edit(fresh, '새 대화 초안'), conversation: 'new' })
  late.resolve(old)
  await opening
  assert.equal((await f.read()).editor.text, '새 대화 초안')
})

test('a temporarily unavailable task cannot lock a draft or keep an unverified suggestion', async t => {
  const f = fixture(t)
  f.chat.edit('main', f.edit(await f.enter(), '한글 초안'))
  f.seen()
  await f.leave()
  const request = f.chat.client.request
  f.chat.client.request = async (method, params) => {
    if (method === 'work.show') throw Error('Task unavailable')
    return request(method, params)
  }
  const snapshot = await f.enter()
  assert.equal(snapshot.editor.text, '한글 초안')
  assert.equal(snapshot.suggestion, undefined)
  f.chat.edit('main', f.edit(snapshot, '한글 초안 유지'))
  assert.equal((await f.read()).editor.text, '한글 초안 유지')
})

test('a revoked suggestion cannot be accepted from an old rendered snapshot', async t => {
  const f = fixture(t)
  await f.enter()
  f.seen()
  await f.leave()
  const snapshot = await f.enter()
  const accept = f.edit(snapshot, snapshot.suggestion.text, 'accept')
  f.settings.prediction = false
  f.chat.revoke()
  assert.throws(() => f.chat.edit('main', accept))
  assert.equal((await f.read()).editor.text, '')
})

test('losing the terminal connection revokes the old editor lease and preserves the draft', async (t) => {
  const f = fixture(t)
  f.chat.edit('main', f.edit(await f.enter(), '보존할 초안'))
  const old = await f.read()
  f.source.conversation = ''
  f.source.connected = false
  assert.equal((await f.read()).lease, undefined)
  assert.throws(() => f.chat.edit('main', f.edit(old, '늦게 도착한 변경')))
  f.source.conversation = 'gen'
  f.source.connected = true
  const restored = await f.read()
  assert.notEqual(restored.lease, old.lease)
  assert.equal(restored.editor.text, '보존할 초안')
})

test('a failed background validation cannot invalidate a newer visible answer', async (t) => {
  const f = fixture(t)
  await f.enter()
  f.seen()
  const old = Promise.withResolvers()
  const request = f.chat.client.request
  f.chat.client.request = () => old.promise
  f.chat.historyChanged(view.sessionId)
  f.chat.client.request = request
  Object.assign(f.source, projectTurns([turn('new-turn')]))
  await f.read()
  f.seen()
  old.reject(Error('Previous request failed'))
  await delay(1)
  await f.leave()
  assert.equal(f.calls[0]?.lastTurnId, 'new-turn')
})

test('u-send: reconcile a lost runtime reply by client ID without changing the next edit', async t => {
  const { QuickChat } = require('../dist/runtime/server/quick-chat')
  const member = { sessionId: view.sessionId, threadId: 'thread', generation: 1 }
  const agent = { ...view, provider: 'codex', conversationId: member.threadId }
  const sent = [], lost = Promise.withResolvers(), reconcile = Promise.withResolvers()
  const baseline = turn('baseline', '이전 질문', '이전 답변')
  let notify, draft = false, reads = 0
  const runtime = {
    session: () => member,
    subscribe(owner, listener) {
      assert.equal(owner, member)
      notify = listener
      return () => {}
    },
    async request(owner, method, params) {
      assert.equal(owner, member)
      if (method === 'thread/turns/list') return ++reads === 1 ? { data: [baseline] } : reconcile.promise
      assert.equal(method, 'turn/start')
      sent.push(params)
      return sent.length === 1 ? lost.promise : { turn: { id: 'second', status: 'inProgress', items: [] } }
    },
  }
  const sessions = {
    info: () => ({ quick: true, processStatus: 'running' }), foreground: () => 'codex',
    quickState: () => draft ? 'unavailable' : 'ready', quickStart() {}, codexSuspended: () => false,
    write() { assert.fail('must not paste into PTY') },
  }
  const server = new QuickChat(sessions, { current: () => view }, { caller: () => agent },
    id => chat.historyChanged(id), runtime)
  const chat = new Chat({
    async request(method, params) {
      if (method === 'chat.read') return server.show(params, params.main, params.recover)
      assert.equal(method, 'chat.send')
      return server.send(params, params.main)
    },
  }, () => ({}), () => true, () => {}, () => {})
  t.after(() => { chat.dispose(); server.dispose() })
  const read = () => chat.read('main', view)
  const edit = (c, text) => ({ ...view, conversation: c.conversation, lease: c.lease,
    editor: { ...c.editor, text, start: text.length, end: text.length } })
  server.bind(agent)
  await delay(0)
  chat.view('main', view)
  const text = '동일한 질문'
  chat.edit('main', edit(await read(), text))
  const sending = chat.send('main', edit(await read(), text))
  chat.view('main', other)
  chat.view('main', view)
  assert.equal((await read()).pendingText, text)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].input[0].text, text)
  assert.ok(sent[0].clientUserMessageId)
  lost.reject(new Error('transport lost'))
  await assert.rejects(sending, /확인하지 못했어요/)
  const uncertain = await read()
  assert.equal(uncertain.unsentText, text)
  assert.equal(uncertain.editor.text, '')
  chat.edit('main', edit(uncertain, '새로운 초안'))
  const first = turn('first', text, '첫 답변')
  first.items[0].clientId = sent[0].clientUserMessageId
  const event = result => notify({ method: 'turn/completed', params: { threadId: member.threadId, turn: result } })
  const tui = turn('tui', text, '터미널에서 입력')
  event(tui)
  assert.equal((await read()).unsentText, text, 'same text in another turn cannot acknowledge this send')
  reconcile.resolve({ data: [tui, first, baseline] })
  await delay(0)
  const confirmed = await read()
  assert.equal(confirmed.editor.text, '새로운 초안')
  assert.equal(confirmed.unsentText, undefined)
  assert.equal(confirmed.pending, false)
  assert.equal(sent.length, 1)
  chat.edit('main', edit(confirmed, text))
  await chat.send('main', edit(await read(), text))
  assert.notEqual(sent[1].clientUserMessageId, sent[0].clientUserMessageId)
  event(first)
  assert.equal((await read()).pendingText, text)
  const second = turn('second', text, '두 번째 답변')
  second.items[0].clientId = sent[1].clientUserMessageId
  event(second)
  const done = await read()
  assert.equal(done.pending, false)
  assert.deepEqual(done.messages.filter(m => m.role === 'user').map(m => m.turnId), ['baseline', 'first', 'tui', 'second'])
  chat.edit('main', edit(done, '터미널 보호'))
  draft = true
  await assert.rejects(chat.send('main', edit(await read(), '터미널 보호')), /입력할 수 없는/)
  assert.equal((await read()).editor.text, '터미널 보호')
  assert.equal(sent.length, 2)
  assert.equal(reads, 2)
})

test('u-history: switching chats restores the visible item when an older page moves it', t => {
  require('./helpers/register-renderer.cjs')
  const previous = { window: global.window, CSS: global.CSS }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete global[key]
      else global[key] = value
    }
  })
  global.window = { munni: {} }
  global.CSS = { escape: key => key }
  const { rememberPosition, restorePosition } = require('../src/renderer/QuickChat')
  const viewport = (offset, top) => {
    const item = {
      getAttribute: () => 'turn/item',
      getBoundingClientRect: () => ({ top: offset - el.scrollTop, bottom: offset + 80 - el.scrollTop }),
    }
    const el = {
      scrollTop: top, clientHeight: 240, scrollHeight: 900,
      getBoundingClientRect: () => ({ top: 0 }),
      querySelector: selector => selector === '.chat-column' ? { children: [item] }
        : selector === '[data-chat-item="turn/item"]' ? item : null,
    }
    return el
  }
  rememberPosition('main', viewport(200, 220))
  rememberPosition('worker', viewport(50, 60))
  const main = viewport(500, 0)
  restorePosition('main', main)
  assert.equal(main.scrollTop, 520)
  const worker = viewport(50, 0)
  restorePosition('worker', worker)
  assert.equal(worker.scrollTop, 60)
})

function cardFixture(t, mainState = 'ready') {
  const { CodexRequests } = require('../dist/runtime/server/codex-requests')
  const { QuickChat } = require('../dist/runtime/server/quick-chat')
  const worker = { ...view, sessionId: 'worker', paneId: 'worker-pane' }
  const members = [view, worker].map(p => ({
    sessionId: p.sessionId, groupId: 'group', generation: 1, threadId: 'thread-' + p.sessionId,
  }))
  const [parent, child] = members
  const writes = [], notifications = []
  const gate = Promise.withResolvers()
  const runtime = {
    session: id => members.find(m => m.sessionId === id),
    owner: id => members.find(m => m.threadId === id),
    subscribe: () => () => {},
    request: async (_, method) => {
      assert.equal(method, 'thread/turns/list')
      return { data: [] }
    },
    respond: async (owner, event, answer, current) => {
      assert.equal(current(), true)
      writes.push({ owner, event, answer })
      await gate.promise
    },
  }
  const requests = new CodexRequests(runtime,
    () => ({ name: '작업자', paneId: worker.paneId }),
    () => { for (const m of members) chat.historyChanged(m.sessionId) }, () => true)
  const pane = id => id === parent.sessionId ? view : worker
  const sessions = {
    info: id => ({ processStatus: 'running', quick: id === view.sessionId }),
    foreground: () => 'codex', quickStart() {}, codexSuspended: () => false,
    quickState: id => id === worker.sessionId ? 'waiting' : mainState,
  }
  const caller = id => ({ provider: 'codex', conversationId: runtime.session(id).threadId })
  const server = new QuickChat(sessions, { current: pane }, { caller }, () => {}, runtime, requests)
  let active
  const chat = new Chat({
    request: async (method, params) => {
      if (method === 'chat.read') return structuredClone(server.show(params, params.main))
      assert.equal(Object.hasOwn(params, 'editor'), false)
      if (method === 'chat.requestPane') return server.requestPane(params, params.main)
      assert.equal(method, 'chat.respond')
      return server.respond(params, params.main)
    },
  }, () => ({}), display => display === active, (display, id) => notifications.push([display, id]), () => {})
  t.after(() => { gate.resolve(); server.dispose(); chat.dispose() })
  for (const m of members) server.bind({ ...pane(m.sessionId), ...caller(m.sessionId) })
  function open(display, target = view) {
    active = display
    chat.view(display, target)
    return chat.read(display, target)
  }
  function event(method, params, id) {
    requests.receive(child, { method, id, params: { threadId: child.threadId, ...params } })
  }
  function approval(id, turnId = 'first') {
    event('item/commandExecution/requestApproval', { turnId, command: 'pwd', itemId: 'command-' + id }, id)
  }
  function cancel(id = 'first') {
    event('turn/completed', { turn: { id, status: 'interrupted' } })
  }
  return { child, worker, open, event, cancel, approval, gate, writes, notifications, chat }
}

test('worker activity: the main chat refreshes after approval and worker completion without taking over the turn', async t => {
  const { approval, gate, chat, open, event, notifications } = cardFixture(t, 'done')
  approval(7)
  const { conversation, requests: [card] } = await open('main')
  gate.resolve()
  await chat.respond('main', { ...view, conversation, ref: card.ref, answer: { decision: 'accept' } })
  const resumed = await chat.read('main', view)
  assert.deepEqual(resumed.requests, [])
  assert.equal(resumed.workerRunning, true)
  assert.equal(resumed.state, 'done')
  assert.equal(resumed.stopVersion, undefined)
  assert.equal(resumed.steerVersion, undefined)
  assert.equal((await open('quick')).workerRunning, true)
  notifications.length = 0
  event('turn/completed', { turn: { id: 'first', status: 'completed' } })
  assert.ok(notifications.some(([display, id]) => display === 'main' && id === view.sessionId))
  assert.ok(!(await chat.read('main', view)).workerRunning)
})

test('u-card: first click reserves only its request across windows, retaining the main draft and worker cards', async t => {
  const { approval, child, worker, gate, chat, open, writes, notifications } = cardFixture(t)
  approval(7)
  approval(8)
  const initial = await open('main')
  const { conversation, lease, editor, requests: [first, second] } = initial
  assert.equal(first.own, false)
  chat.edit('main', { ...view, conversation, lease, editor: { ...editor, text: '초안', start: 2, end: 2 } })
  const input = { ...view, conversation, ref: first.ref, answer: { decision: 'decline' }, editor }
  assert.equal(await chat.requestPane('main', input), worker.paneId)
  const send = chat.respond('main', input)
  await assert.rejects(chat.respond('main', input))
  const otherWindow = await open('quick')
  assert.equal(otherWindow.requests[0].sending, true)
  assert.ok(!otherWindow.requests[1].sending)
  assert.equal(otherWindow.state, 'ready')
  assert.equal(otherWindow.editor.text, '초안')
  await assert.rejects(chat.respond('quick', input))
  const own = await open('main', worker)
  assert.equal(own.requests[0].own, true)
  assert.equal(own.state, 'waiting')
  assert.equal(own.requests[0].ref, first.ref)
  await assert.rejects(chat.respond('main', input))
  gate.resolve()
  await send
  assert.equal(writes.length, 1)
  assert.equal(writes[0].owner, child)
  assert.deepEqual(writes[0].answer, input.answer)
  assert.equal(writes[0].event.id, 7)
  assert.deepEqual((await chat.read('main', worker)).requests.map(r => r.ref), [second.ref])
  const back = await open('quick')
  assert.equal(back.editor.text, '초안')
  assert.equal(back.requests[0].ref, second.ref)
  assert.equal(back.pending, false)
  assert.ok(notifications.some(([display, id]) => display === 'quick' && id === view.sessionId))
  await assert.rejects(chat.respond('quick', input))
  await assert.rejects(chat.respond('quick', { ...input, conversation: 'previous', ref: second.ref }))
  await chat.respond('quick', { ...input, ref: second.ref })
  assert.deepEqual(writes.map(w => w.event.id), [7, 8])
})

test('u-card: a stale quick button cannot answer after terminal resolution, turn cancellation or a view change', async t => {
  const { approval, cancel, event, worker, chat, open, writes } = cardFixture(t)
  approval(7)
  approval('7')
  const initial = await open('quick')
  const [number, string] = initial.requests
  const answer = ref => chat.respond('quick', { ...view, conversation: initial.conversation, ref, answer: { decision: 'accept' } })
  event('serverRequest/resolved', { requestId: 7 })
  // The quick renderer has not refreshed yet.
  await assert.rejects(answer(number.ref))
  assert.deepEqual((await open('main', worker)).requests.map(c => c.ref), [string.ref])
  await assert.rejects(answer(string.ref))
  cancel()
  event('serverRequest/resolved', { requestId: '7' })
  approval(7, 'second')
  const again = await open('quick')
  assert.equal(again.requests.length, 1)
  assert.notEqual(again.requests[0].ref, number.ref)
  assert.equal(again.complete, undefined)
  await assert.rejects(answer(string.ref))
  await assert.rejects(answer(number.ref))
  cancel('second')
  await assert.rejects(answer(again.requests[0].ref))
  assert.deepEqual((await open('main')).requests, [])
  assert.deepEqual(writes, [])
})

test('u-history: first binding carries the pending scroll position only to its own conversation', t => {
  require('./helpers/register-renderer.cjs')
  const previous = global.window
  t.after(() => {
    if (previous === undefined) delete global.window
    else global.window = previous
  })
  global.window = { munni: {} }
  const { rememberPosition, restorePosition } = require('../src/renderer/QuickChat')
  // The pending bubble has no item anchor and the browser clamps its top
  // to zero. The first answer makes the same viewport scrollable.
  const viewport = (overflow, top = 0) => ({
    clientHeight: 240, scrollHeight: 240 + overflow,
    get scrollTop() { return top },
    set scrollTop(value) { top = Math.min(overflow, Math.max(0, value)) },
    getBoundingClientRect: () => ({ top: 0 }),
    querySelector: () => null,
  })
  const pending = viewport(0)
  restorePosition('s/pending/first', pending)
  assert.equal(pending.scrollTop, 0)
  const answer = viewport(2393.5)
  restorePosition('s/ref-a', answer, 's/pending/first')
  assert.equal(answer.scrollTop, 0)
  const other = viewport(600)
  restorePosition('s/ref-b', other, 's/pending/first')
  assert.equal(other.scrollTop, 600, 'the temporary entry is consumed only once')

  rememberPosition('s/ref-a', viewport(800, 230))
  rememberPosition('s/pending/reconnect', viewport(800, 50))
  restorePosition('s/ref-a', answer, 's/pending/reconnect')
  assert.equal(answer.scrollTop, 230, 'the existing stable position wins')
  restorePosition('s/ref-c', other, 's/pending/reconnect')
  assert.equal(other.scrollTop, 600, 'a discarded temporary entry cannot leak')
  restorePosition('s/ref-b', answer, 's/pending/new')
  assert.equal(answer.scrollTop, 600, 'other conversations keep their positions')

  rememberPosition('s/pending/another', viewport(800, 120))
  restorePosition('other/ref-a', answer, 'other/pending/another')
  assert.equal(answer.scrollTop, 2393.5, 'a different session opens at the bottom')
  restorePosition('s/ref-d', answer, 's/pending/another')
  assert.equal(answer.scrollTop, 120, 'nonzero temporary positions also transfer')
  restorePosition('s/ref-d', other, 's/pending/reopened')
  assert.equal(other.scrollTop, 120, 'reconnecting with a new token restores the stable key')
})
