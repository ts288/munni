const test = require('node:test')
const assert = require('node:assert/strict')
const { CodexRequests } = require('../dist/runtime/server/codex-requests')
const { internalPrompt } = require('../dist/runtime/shared/quick')
const { desktopMethods } = require('../dist/runtime/shared/protocol')

function fixture() {
  const members = new Map()
  const messages = [], decisions = [], changes = []
  function member(groupId, role, generation = 1) {
    const sessionId = groupId + '-' + role
    const m = { groupId, sessionId, threadId: 'thread-' + sessionId, generation, role }
    members.set(sessionId, m)
    return m
  }
  const main = member('a', 'main'), worker = member('a', 'worker')
  const runtime = {
    session: id => members.get(id),
    owner: thread => [...members.values()].find(m => m.threadId === thread),
    respond: async (owner, event, result, valid) => {
      await Promise.resolve()
      assert.equal(valid(), true)
      decisions.push({ owner, event, result })
    },
    request: async (owner, method, params) => { messages.push({ owner, method, params }) },
  }
  const access = (viewer, owner) => viewer === owner || (viewer.role === 'main' && owner.assigned !== false)
    ? { name: owner.role, paneId: 'pane-' + owner.sessionId } : undefined
  const requests = new CodexRequests(runtime, access, owner => changes.push(owner), owner => !owner.drafting)
  function event(m, method, params, id) {
    const e = { method, id, params: { threadId: m.threadId, turnId: 'turn', itemId: 'item', ...params } }
    requests.receive(m, e)
    return e
  }
  return { main, worker, runtime, member, requests, messages, decisions, changes, event }
}

const command = 'item/commandExecution/requestApproval'
const file = 'item/fileChange/requestApproval'
const permissions = 'item/permissions/requestApproval'
const ask = 'item/tool/requestUserInput'
const mcp = 'mcpServer/elicitation/request'
const allow = { decision: 'accept' }
const deny = { decision: 'decline' }

test('u-approval: paired viewers see scoped decisions and identical RPC IDs stay on their original server', async () => {
  const { main, worker, requests, event, member, decisions } = fixture()
  const b = member('b', 'main'), second = member('b', 'worker'), sibling = member('a', 'sibling')
  assert.ok(desktopMethods.has('chat.respond') && desktopMethods.has('chat.requestPane'))
  const profile = { network: { enabled: true }, fileSystem: { write: ['/work/out'], read: null } }
  const send = owner => {
    const first = event(owner, command, {
      command: 'echo ok', cwd: '/work', reason: '테스트', networkApprovalContext: { protocol: 'https', host: 'example.test' },
      availableDecisions: ['accept', 'acceptForSession', 'decline', { acceptWithExecpolicyAmendment: {} }],
      proposedExecpolicyAmendment: ['private-policy'], approvalId: 'private-callback',
    }, 7)
    event(owner, 'item/started', { item: { type: 'fileChange', id: 'item', changes: [
      { path: '/work/out/a', kind: { type: 'update', move_path: '/work/out/b' }, diff: 'private-diff' },
    ] } })
    event(owner, file, { grantRoot: '/work/out' }, '7')
    event(owner, permissions, { cwd: '/work', permissions: profile }, 8)
    return first
  }
  const original = send(worker)
  send(second)
  const [cmd, patch, grant] = requests.list(main)
  const other = requests.list(b)
  assert.equal(other.length, 3)
  assert.equal(requests.list(worker)[0].ref, cmd.ref)
  assert.equal(requests.list(worker)[0].own, true)
  assert.equal(cmd.own, false)
  assert.deepEqual(requests.list(sibling), [])
  assert.deepEqual(cmd.decisions, ['accept', 'decline'])
  assert.match(cmd.details.join(' '), /echo ok.*테스트.*https:\/\/example.test.*\/work/)
  assert.match(patch.details.join(' '), /out\/a.*out\/b.*\/work\/out/)
  assert.match(grant.details.join(' '), /네트워크.*쓰기.*\/work\/out/)
  assert.doesNotMatch(JSON.stringify(requests.list(main)), /private|thread-|requestId|generation|turnId|itemId/)
  await assert.rejects(requests.respond(main, other[0].ref, allow))
  await assert.rejects(requests.respond(main, cmd.ref, { decision: 'acceptForSession' }))
  await assert.rejects(requests.respond(main, cmd.ref, { decision: 'cancel' }))
  worker.assigned = false
  await assert.rejects(requests.respond(main, cmd.ref, allow))
  worker.assigned = true
  await requests.respond(main, cmd.ref, allow)
  assert.equal(decisions[0].owner, worker)
  assert.equal(decisions[0].event, original)
  requests.receive(worker, original)
  assert.equal(requests.list(main).length, 2)
  event(worker, 'serverRequest/resolved', { requestId: 7 })
  await requests.respond(worker, patch.ref, deny)
  await requests.respond(main, grant.ref, { ...allow, scope: 'session', permissions: { fileSystem: { write: ['/'] } } })
  event(worker, file, { grantRoot: '/work/out' }, 10)
  await requests.respond(main, requests.list(main)[0].ref, { decision: 'cancel' })
  event(worker, permissions, { cwd: '/work', permissions: profile }, 11)
  await requests.respond(main, requests.list(main)[0].ref, deny)
  assert.deepEqual(decisions.map(d => [d.event.id, d.result]), [
    [7, allow], ['7', deny], [8, { permissions: profile, scope: 'turn' }],
    [10, { decision: 'cancel' }], [11, { permissions: {}, scope: 'turn' }],
  ])
  assert.deepEqual(requests.list(main), [])
  assert.deepEqual(requests.list(b), other)
  const next = member('b', 'worker', 2), newMain = member('b', 'main', 2)
  send(next)
  await assert.rejects(requests.respond(newMain, other[0].ref, allow))
  await assert.rejects(requests.respond(b, other[0].ref, allow))
  event(second, 'serverRequest/resolved', { requestId: 7 })
  assert.equal(requests.list(newMain).length, 3)
  assert.equal(decisions.length, 5)
})

test('u-approval: a changed patch during approval invalidates the in-flight decision', async () => {
  const { main, worker, requests, event, decisions } = fixture()
  event(worker, file, { grantRoot: '/work' }, 3)
  const [old] = requests.list(main)
  const response = requests.respond(main, old.ref, allow)
  event(worker, 'item/fileChange/patchUpdated', { changes: [{ path: '/work/new', kind: { type: 'delete' } }] })
  await assert.rejects(response)
  assert.equal(decisions.length, 0)
  const [current] = requests.list(main)
  assert.notEqual(current.ref, old.ref)
  assert.ok(!current.sending)
  assert.match(current.details[0], /new/)
  await requests.respond(main, current.ref, deny)
  assert.deepEqual(decisions.map(d => d.result), [deny])
})

test('u-approval: an unknown scope, human verification or changed path cannot reuse a decision', async () => {
  const { main, worker, requests, event, decisions } = fixture()
  event(worker, command, { command: 'pwd', kind: 'humanCommand' }, 1)
  event(worker, permissions, { cwd: '/work', permissions: { unknown: true } }, 2)
  event(worker, command, { command: 'pwd', availableDecisions: [] }, 3)
  for (const card of requests.list(main)) {
    assert.equal(card.kind, 'terminal')
    assert.equal(requests.pane(main, card.ref), 'pane-a-worker')
    await assert.rejects(requests.respond(main, card.ref, allow))
  }
  event(worker, file, { grantRoot: '/work' }, 4)
  const old = requests.list(main).at(-1)
  event(worker, 'item/started', { item: { type: 'fileChange', id: 'item', changes: [{ path: '/work/new' }] } })
  await assert.rejects(requests.respond(main, old.ref, allow))
  assert.match(requests.list(main).at(-1).details[0], /new/)
  const current = requests.list(main).at(-1)
  event(worker, 'item/fileChange/patchUpdated', { changes: [{ path: '/work/updated', kind: { type: 'delete' } }] })
  requests.history(worker, [{ id: 'turn', status: 'inProgress', items: [
    { type: 'fileChange', id: 'item', changes: [{ path: '/work/new' }] },
  ] }])
  await assert.rejects(requests.respond(main, current.ref, allow))
  assert.match(requests.list(main).at(-1).details[0], /삭제.*updated/)
  assert.equal(decisions.length, 0)
})

const asyncItem = { type: 'agentMessage', id: 'original', delivery: 'async', text: 'private conversation',
  questions: [{ title: '방향?', options: ['왼쪽', '오른쪽'] }, { title: '이유?', options: null }] }
test('an old question stays answerable without masking a new turn, live question or approval', () => {
  const { main, worker, requests, event } = fixture()
  const wait = () => requests.pendingWait(worker.sessionId)
  requests.history(worker, [{ id: 'past', status: 'completed', startedAt: 100, items: [asyncItem] }])
  event(worker, 'turn/started', { turn: { id: 'turn' } })
  assert.deepEqual(wait(), { kind: 'question', since: 100000, previousTurn: true })
  event(worker, 'item/completed', { item: { ...asyncItem, id: 'new' } })
  assert.equal(requests.list(main).length, 2)
  assert.equal(wait().previousTurn, undefined)
  event(worker, command, { command: 'ls', cwd: '/work' }, 21)
  assert.equal(wait().kind, 'permission')
  event(worker, 'serverRequest/resolved', { requestId: 21 })
  assert.equal(wait().kind, 'question')
  assert.equal(wait().previousTurn, undefined)
  event(worker, 'turn/completed', { turn: { id: 'turn', status: 'completed' } })
  event(worker, 'turn/started', { turn: { id: 'third' } })
  assert.equal(wait().previousTurn, true)
  assert.equal(requests.list(main).length, 2)
})

test('an outstanding approval takes priority without closing an unanswered question', async () => {
  const { main, worker, requests, event } = fixture()
  const wait = () => requests.pendingWait(worker.sessionId)
  event(worker, 'item/completed', { item: asyncItem })
  const [original] = requests.list(main)
  assert.equal(wait().kind, 'question')
  event(worker, 'turn/completed', { turn: { id: 'turn', status: 'completed' } })
  assert.deepEqual(wait(), { kind: 'question', since: original.at })
  event(worker, mcp, { turnId: null, mode: 'form', serverName: 'local',
    message: '확인', requestedSchema: { type: 'object', properties: {} } }, 90)
  assert.equal(wait().kind, 'permission')
  event(worker, 'serverRequest/resolved', { requestId: 90 })
  assert.deepEqual(wait(), { kind: 'question', since: original.at })
  await requests.respond(main, original.ref, { answers: ['왼쪽', '가독성'] })
  assert.equal(wait(), undefined)
})

test('worker activity: only live owned turns suppress main completion, including the turn after an async reply', async () => {
  const { main, worker, member, event, requests, changes, messages } = fixture()
  const second = member('a', 'second'), other = member('b', 'main')
  const running = () => requests.hasRunningWorker(main)
  event(main, 'turn/started', { turn: { id: 'main' } })
  assert.equal(running(), false)
  event(worker, 'item/completed', { item: asyncItem })
  const [question] = requests.list(main)
  assert.equal(running(), true)
  event(worker, 'turn/completed', { turn: { id: 'turn', status: 'completed' } })
  assert.equal(running(), false)
  await requests.respond(main, question.ref, { answers: ['왼쪽', '테스트'] })
  assert.equal(messages[0].method, 'turn/start')
  assert.deepEqual(requests.list(main), [])
  changes.length = 0
  event(worker, 'turn/started', { turn: { id: 'follow' } })
  assert.equal(running(), true)
  assert.equal(requests.hasRunningWorker(other), false)
  assert.equal(requests.hasRunningWorker(second), false)
  worker.assigned = false
  assert.equal(running(), false)
  worker.assigned = true
  event(worker, 'item/completed', { turnId: 'follow', item: { type: 'agentMessage', text: 'private' } })
  event(worker, 'turn/completed', { turn: { id: 'turn', status: 'completed' } })
  assert.deepEqual(changes, [worker])
  requests.history(second, [{ id: 'resumed', status: 'inProgress', items: [] }])
  event(worker, 'turn/completed', { turn: { id: 'follow', status: 'completed' } })
  assert.equal(running(), true)
  requests.remove(second)
  assert.equal(running(), false)
  assert.deepEqual(changes, [worker, second, worker, second])
})

test('u-question: multiple selections and text use the original RPC, async replies are ordinary correlated input', async () => {
  const { main, worker, requests, event, decisions, messages } = fixture()
  const rpc = event(worker, ask, { isBlocking: false, autoResolutionMs: 1, questions: [
    { id: 'choice', question: '색상?', options: [{ label: 'blue', description: '파랑' }], isOther: false },
    { id: 'free', question: '다른 값?', options: [{ label: 'none' }], isOther: true },
  ] }, 'rpc')
  event(worker, 'item/completed', { item: asyncItem })
  const [form, prompt] = requests.list(main)
  assert.equal(form.blocking, false)
  assert.equal(form.questions[0].free, false)
  assert.equal(form.questions[1].free, true)
  assert.equal(prompt.blocking, false)
  assert.doesNotMatch(JSON.stringify(requests.list(main)), /original|private conversation|rpc/)
  await assert.rejects(requests.respond(main, form.ref, { answers: ['red', '비공개'] }))
  await assert.rejects(requests.respond(main, form.ref, { answers: ['blue'] }))
  await requests.respond(main, form.ref, { answers: ['blue', '직접 입력'] })
  assert.deepEqual(decisions, [{ owner: worker, event: rpc,
    result: { answers: { choice: { answers: ['blue'] }, free: { answers: ['직접 입력'] } } } }])
  worker.drafting = true
  const reply = { answers: ['왼쪽', '경로 <a>'] }
  await assert.rejects(requests.respond(main, prompt.ref, reply))
  worker.drafting = false
  await requests.respond(main, prompt.ref, reply)
  assert.equal(messages.length, 1)
  const { owner, method, params } = messages[0]
  assert.equal(owner, worker)
  assert.equal(method, 'turn/steer')
  assert.equal(params.expectedTurnId, 'turn')
  assert.equal(params.input[0].type, 'text')
  const body = params.input[0].text
  assert.equal(internalPrompt(body), true)
  assert.deepEqual(JSON.parse(body.split('\n')[1]), [
    { answer: '왼쪽', question: '방향?', questionItemId: 'original' },
    { answer: '경로 <a>', question: '이유?', questionItemId: 'original' },
  ])
  const page = [{ id: 'turn', status: 'completed', items: [
    asyncItem, { type: 'userMessage', id: 'reply', content: params.input },
  ] }]
  requests.history(worker, page)
  requests.remove(worker)
  requests.history(worker, page)
  assert.deepEqual(requests.list(main), [])
  await assert.rejects(requests.respond(worker, prompt.ref, reply))
  assert.equal(messages.length, 1)
  assert.equal(decisions.length, 1)
})

test('u-question: a rejected steer keeps the answer form, a lost receipt never invites a duplicate', async () => {
  const { CodexAppError } = require('../dist/runtime/runtime/codex-app')
  const answer = { answers: ['왼쪽', '입력 유지'] }
  for (const outcome of ['rejected', 'timeout', 'cancelled', 'answered']) {
    const { main, worker, runtime, requests, event } = fixture()
    event(worker, 'item/completed', { item: asyncItem })
    const [{ ref }] = requests.list(main)
    const pending = Promise.withResolvers()
    runtime.request = async (_, method) => {
      assert.equal(method, 'turn/steer')
      return pending.promise
    }
    const sending = requests.respond(main, ref, answer)
    await assert.rejects(requests.respond(worker, ref, answer))
    if (outcome === 'answered') {
      const text = '<send_user_message_question_reply>\n[{"answer":"yes","question":"Q","questionItemId":"original"}]\n</send_user_message_question_reply>'
      event(worker, 'item/completed', { item: { type: 'userMessage', content: [{ type: 'text', text }] } })
    }
    const status = outcome === 'cancelled' ? 'interrupted' : 'completed'
    event(worker, 'turn/completed', { turn: { id: 'turn', status } })
    pending.reject(new CodexAppError({ stage: 'live', reason: outcome === 'timeout' ? 'timeout' : 'rpc' }))
    await assert.rejects(sending)
    requests.history(worker, [{ id: 'turn', status, items: [asyncItem] }])
    if (outcome === 'rejected') {
      const [retry] = requests.list(main)
      assert.equal(retry?.ref, ref)
      assert.ok(!retry.sending)
      const calls = []
      runtime.request = async (_, method) => calls.push(method)
      await requests.respond(main, ref, answer)
      assert.deepEqual(calls, ['turn/start'])
    }
    assert.deepEqual(requests.list(main), [])
  }
})

test('u-question: a terminal answer or cancellation wins over delayed pages and malformed or secret prompts stay in the TUI', async () => {
  const { main, worker, requests, event, decisions, messages } = fixture()
  event(worker, 'item/completed', { item: { id: 'plain', type: 'agentMessage', text: '로그인할까요?' } })
  assert.deepEqual(requests.list(main), [])
  event(worker, 'item/completed', { item: asyncItem })
  const [pending] = requests.list(main)
  const body = '<send_user_message_question_reply>\n[{"answer":"x","question":"방향?","questionItemId":"original"}]\n</send_user_message_question_reply>'
  event(worker, 'item/started', { item: { type: 'userMessage', id: 'q', content: [{ type: 'text', text: body }] } })
  requests.history(worker, [{ id: 'turn', status: 'inProgress', items: [asyncItem] }])
  await assert.rejects(requests.respond(main, pending.ref, { answers: ['왼쪽', '별도 답'] }))
  assert.deepEqual(requests.list(main), [])
  event(worker, ask, { questions: [{ question: 'secret', id: 'password', isSecret: true }] }, 1)
  const confirm = { serverName: 'local', mode: 'form', message: '확인', requestedSchema: { type: 'object', properties: {} } }
  event(worker, mcp, { ...confirm, mode: 'url', url: 'private' }, 2)
  event(worker, mcp, { ...confirm, requestedSchema: { type: 'object', properties: { key: { type: 'string' } } } }, 3)
  for (const card of requests.list(main)) {
    assert.equal(card.kind, 'terminal')
    assert.doesNotMatch(JSON.stringify(card), /private|password|secret/)
    await assert.rejects(requests.respond(main, card.ref, allow))
  }
  event(worker, mcp, confirm, 4)
  await requests.respond(main, requests.list(main).at(-1).ref, allow)
  assert.deepEqual(decisions.map(d => d.result), [{ action: 'accept', content: {}, _meta: null }])
  event(worker, 'turn/completed', { turn: { id: 'turn', status: 'interrupted' } })
  assert.deepEqual(requests.list(main), [])
  requests.history(worker, [{ id: 'another', status: 'completed', items: [{ ...asyncItem, id: 'later' }] }])
  await requests.respond(worker, requests.list(worker)[0].ref, { answers: ['오른쪽', '새 답'] })
  assert.equal(messages[0].method, 'turn/start')
  assert.equal(messages.length, 1)
})

test('inline chat: a TUI reply leaves a read-only worker question live and on resume, without exposing answers', async () => {
  const { main, worker, requests, event, member } = fixture()
  const id = 'call-1'
  const item = { ...asyncItem, id }
  const reply = key => ({ type: 'userMessage', content: [{ type: 'text', text:
    '<send_user_message_question_reply>\n' +
    JSON.stringify([{ question: '방향?', answer: 'private answer', questionItemId: JSON.stringify(key) }]) +
    '\n</send_user_message_question_reply>' }] })
  const response = reply(['request_user_input_async', id, 0])
  event(worker, 'item/completed', { item })
  const [{ ref }] = requests.list(main)
  for (const key of [['other', id, 0], ['request_user_input_async', id, -1], ['request_user_input_async', id]]) {
    event(worker, 'item/completed', { item: reply(key) })
    assert.equal(requests.list(main)[0].ref, ref)
  }
  event(worker, 'item/completed', { item: response })
  event(worker, 'item/completed', { item: response })
  assert.deepEqual(requests.list(main), [])
  await assert.rejects(requests.respond(main, ref, { answers: ['왼쪽', '두 번째'] }))
  const check = () => {
    const rows = requests.answeredQuestions(main, [])
    assert.equal(rows.length, 1)
    assert.equal(rows[0].kind, 'answered')
    assert.equal(rows[0].name, 'worker')
    assert.deepEqual(rows[0].titles, ['방향?', '이유?'])
    assert.doesNotMatch(JSON.stringify(rows), /call-1|private|question_reply|paneId|options|ref/)
  }
  check()
  assert.deepEqual(requests.answeredQuestions(member('b', 'main'), []), [])
  worker.assigned = false
  assert.deepEqual(requests.answeredQuestions(main, []), [])
  worker.assigned = true
  requests.remove(worker)
  requests.history(worker, [
    { id: 'follow', status: 'completed', items: [response] },
    { id: 'turn', startedAt: 1700000000, status: 'completed', items: [item] },
  ])
  check()
  assert.deepEqual(requests.list(main), [])
  assert.equal(requests.answeredQuestions(main, [])[0].at, 1700000000000)
})

test('inline chat: swapping one request for another in a turn event refreshes the owner', () => {
  const { main, worker, requests, event, changes } = fixture()
  event(worker, command, { command: 'pwd' }, 1)
  assert.equal(requests.list(main)[0].kind, 'command')
  changes.length = 0
  event(worker, 'turn/completed', { turn: { id: 'turn', status: 'completed', items: [asyncItem] } })
  assert.deepEqual(requests.list(main).map(r => r.kind), ['async'])
  assert.deepEqual(changes, [worker])
})

test('inline chat: only an actual answer closes a question, including on resume after interruption', () => {
  const { main, worker, requests, event } = fixture()
  const reply = (index, prefix = '') => ({ type: 'userMessage', content: [{ type: 'text', text:
    prefix + '<send_user_message_question_reply>\n' + JSON.stringify([{ answer: 'private', question: '방향?',
      questionItemId: JSON.stringify(['request_user_input_async', asyncItem.id, index]) }]) +
    '\n</send_user_message_question_reply>' }] })
  event(worker, 'item/completed', { item: asyncItem })
  const [card] = requests.list(main)
  for (const item of [reply(0, '예시를 읽어줘 '), reply(2)]) {
    event(worker, 'item/completed', { item })
    assert.equal(requests.list(main)[0]?.ref, card.ref)
    assert.deepEqual(requests.answeredQuestions(main, []), [])
  }
  const items = [asyncItem, reply(0), { ...asyncItem, id: 'cancelled', questions: [{ title: '취소됨?' }] }]
  for (const status of ['interrupted', 'failed']) {
    requests.remove(worker)
    requests.history(worker, [{ id: 'turn', status, items }])
    assert.deepEqual(requests.list(main), [])
    assert.deepEqual(requests.answeredQuestions(main, []).map(row => row.titles), [['방향?', '이유?']])
  }
})

test('inline chat: completed, cancelled and unconfirmed questions have distinct outcomes', async () => {
  const { main, worker, requests, event, runtime } = fixture()
  event(worker, 'item/completed', { item: asyncItem })
  const [pending] = requests.list(main)
  await requests.respond(main, pending.ref, { answers: ['왼쪽', 'private'] })
  event(worker, 'item/completed', { item: { ...asyncItem, id: 'unknown' } })
  runtime.request = async () => { throw new Error('connection lost') }
  await assert.rejects(requests.respond(main, requests.list(main)[0].ref, { answers: ['왼쪽', 'private'] }))
  event(worker, 'item/completed', { item: { ...asyncItem, id: 'interrupted' } })
  event(worker, 'turn/completed', { turn: { id: 'turn', status: 'interrupted' } })
  assert.deepEqual(requests.list(main), [])
  const rows = requests.answeredQuestions(main, [])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].key, pending.ref)
  assert.doesNotMatch(JSON.stringify(rows), /private/)
})

test('inline chat: questions and approvals share message order without duplicating the provider form', () => {
  const { chatRows } = require('../dist/runtime/shared/chat-rows')
  const { main, worker, requests, event } = fixture()
  const messages = [
    { role: 'user', turnId: 'turn', itemId: 'start', at: 1000, text: '질문' },
    { role: 'assistant', turnId: 'turn', itemId: 'original', at: 1000, text: '방향?' },
    { role: 'assistant', turnId: 'turn', itemId: 'end', at: 5000, text: '답변' },
  ]
  requests.history(main, [{ id: 'turn', status: 'inProgress', startedAt: 1, items: [asyncItem] }])
  requests.history(worker, [{ id: 'turn', status: 'inProgress', startedAt: 2, items: [asyncItem] }])
  event(worker, command, { command: 'pwd' }, 1)
  const activity = [{ kind: 'completed', key: 'child', at: 3000, name: 'UI', title: '화면 수정' }]
  const view = chatRows({ messages, requests: requests.list(main, messages), activity })
  assert.deepEqual(view.rows.map(row => row.kind), ['message', 'question', 'question', 'completed', 'message', 'approval'])
  assert.equal(view.rows[1].card.own, true)
  assert.equal(view.rows[2].card.name, 'worker')
  assert.equal(view.rows[5].card.kind, 'command')
  assert.equal(view.rows[5].card.name, 'worker')
  assert.equal(messages.length, 3)
})

test('inline chat: approvals do not replace assistant text and keep their independent references', () => {
  const { chatRows } = require('../dist/runtime/shared/chat-rows')
  const messages = [{ role: 'assistant', text: 'before', at: 10 }, { role: 'assistant', text: 'after', at: 40 }]
  const requests = [
    { kind: 'command', own: true, ref: 'main', at: 30, messageIndex: 0 },
    { kind: 'permissions', own: false, ref: 'worker', at: 20 },
    { kind: 'terminal', own: false, ref: 'other' },
  ]
  const order = pending => chatRows({ messages, requests: pending }).rows.map(r => r.card?.ref ?? r.message.text)
  assert.deepEqual(order(requests), ['before', 'worker', 'main', 'after', 'other'])
  assert.deepEqual(order(requests.slice(1)), ['before', 'worker', 'after', 'other'])
})

test('u-question: a reply during an active turn does not replace its original chat input or enter chat history', async t => {
  const { main, runtime, requests } = fixture()
  const { QuickChat } = require('../dist/runtime/server/quick-chat')
  const pane = { sessionId: main.sessionId, paneId: 'p', tabId: 'tab' }
  const agent = { ...pane, provider: 'codex', conversationId: main.threadId }
  const text = '<send_user_message_question_reply>\n[{"answer":"private","question":"Q","questionItemId":"saved"}]\n</send_user_message_question_reply>'
  const item = { type: 'userMessage', id: 'reply', content: [{ type: 'text', text }] }
  const turn = { id: 'turn', status: 'inProgress', items: [
    { type: 'userMessage', id: 'prompt', content: [{ type: 'text', text: '원래 요청' }] }, item,
  ] }
  let emit
  runtime.subscribe = (_, listener) => { emit = listener; return () => {} }
  runtime.request = async () => ({ data: [turn] })
  const sessions = {
    info: () => ({ processStatus: 'running', quick: true }), foreground: () => 'codex',
    codexSuspended: () => false, quickStart() {}, quickState: () => 'running', stopVersion: () => 1,
  }
  const chat = new QuickChat(sessions, { current: () => pane }, { caller: () => agent }, () => {}, runtime, requests)
  t.after(() => chat.dispose())
  chat.bind(agent)
  await new Promise(resolve => setImmediate(resolve))
  const check = () => assert.deepEqual(chat.show(pane).messages.map(m => m.text), ['원래 요청'])
  check()
  emit({ method: 'item/completed', params: { threadId: main.threadId, turnId: turn.id, item } })
  emit({ method: 'turn/completed', params: { threadId: main.threadId, turn: { ...turn, status: 'completed' } } })
  check()
})
