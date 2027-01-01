const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { PassThrough } = require('node:stream')
const { EventEmitter } = require('node:events')
const { peer } = require('./helpers/codex-app-server.cjs')
const { CodexLive } = require('../dist/runtime/runtime/codex-live')
const { CodexApp } = require('../dist/runtime/runtime/codex-app')

async function connect(t, path) {
  const read = await peer(t, path)
  const events = []
  const closed = []
  const client = new CodexLive(path, event => events.push(event), error => closed.push(error))
  t.after(() => client.close())
  const { message, send, socket } = await read()
  assert.equal(message.method, 'initialize')
  assert.equal(message.params.capabilities.experimentalApi, true)
  send({ id: message.id, result: {} })
  await client.ready
  assert.equal((await read()).message.method, 'initialized')
  return { client, events, closed, read, send, socket }
}

test('u-rpc: independent Unix connections keep replies, requests and notifications separate', { timeout: 5000 }, async t => {
  const dir = mkdtempSync('/tmp/munni live-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const a = await connect(t, join(dir, 'a'))
  const b = await connect(t, join(dir, 'b'))
  const callA = a.client.request('thread/read', {})
  const callB = b.client.request('thread/read', {})
  const { id } = (await a.read()).message
  assert.equal((await b.read()).message.id, id)
  const approval = { id, method: 'item/commandExecution/requestApproval', params: { threadId: 't' } }
  const notice = { method: 'turn/started', params: { threadId: 't' } }
  a.send(approval)
  a.send(notice)
  b.send({ id, result: 'B' })
  b.send(notice)
  b.send(approval)
  a.send({ id, result: 'A' })
  assert.deepEqual(await Promise.all([callA, callB]), ['A', 'B'])
  // A subsequent round trip ensures all earlier frames have arrived.
  const barrier = b.client.request('thread/read', {})
  b.send({ id: (await b.read()).message.id, result: null })
  await barrier
  assert.deepEqual(a.events, [approval, notice])
  assert.deepEqual(b.events, [notice, approval])
  assert.throws(() => b.client.respond(a.events[0], {}))
  a.client.respond(a.events[0], { decision: 'decline' })
  assert.deepEqual((await a.read()).message, { id, result: { decision: 'decline' } })
  assert.throws(() => a.client.respond(a.events[0], {}))

  const pending = a.client.request('thread/read', {})
  await a.read()
  a.socket.terminate()
  await assert.rejects(pending)
  assert.equal(a.closed.length, 1)
  assert.equal(b.closed.length, 0)
  b.client.respond(b.events[1], { decision: 'decline' })
  assert.equal((await b.read()).message.id, id)

  // String and numeric RPC IDs are distinct. A terminal can resolve one
  // while this client is still holding the other.
  b.send({ ...approval, id: String(id) })
  b.send(approval)
  b.send({ method: 'serverRequest/resolved', params: { threadId: 't', requestId: id } })
  const error = b.client.request('thread/read', {})
  b.send({ id: (await b.read()).message.id, error: { code: -1, message: 'sensitive' } })
  await assert.rejects(error, e => e.diagnostic.rpcCode === -1 && !JSON.stringify(e).includes('sensitive'))
  assert.throws(() => b.client.respond(b.events[3], {}))
  b.client.respond(b.events[2], { decision: 'decline' })
  assert.equal((await b.read()).message.id, String(id))
  assert.equal(b.closed.length, 0)
})

test('u-rpc: the isolated stdio clients still refuse server requests', async t => {
  const dir = mkdtempSync('/tmp/munni-stdio-')
  const previous = process.env.PATH
  t.after(() => {
    process.env.PATH = previous
    rmSync(dir, { recursive: true, force: true })
  })
  writeFileSync(join(dir, 'codex'), '', { mode: 0o700 })
  process.env.PATH = dir
  for (const purpose of ['history', 'prediction']) {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    })
    const mock = t.mock.method(require('node:child_process'), 'spawn', () => child)
    const app = new CodexApp(dir, undefined, purpose)
    mock.mock.restore()
    const id = JSON.parse(child.stdin.read()).id
    child.stdout.write(JSON.stringify({ id, result: {} }) + '\n')
    await app.ready
    assert.equal(JSON.parse(child.stdin.read()).method, 'initialized')
    const sent = once(child.stdin, 'data')
    const pending = app.request('thread/read', {})
    const call = JSON.parse((await sent)[0])
    child.stdout.write(JSON.stringify({ id: call.id, method: 'item/commandExecution/requestApproval' }) + '\n')
    await assert.rejects(pending, error => error.diagnostic.reason === 'server-request')
    assert.equal(app.closed, true)
    assert.equal(child.stdin.destroyed, true)
  }
})
