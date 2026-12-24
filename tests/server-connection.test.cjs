const test = require('node:test')
const assert = require('node:assert/strict')
const { duplexPair } = require('node:stream')
const runtime = require('../dist/runtime/runtime/paths')
const { protocolVersion } = require('../dist/runtime/shared/protocol')
const { buildVersion, sendMessage, readMessages } = require('../dist/runtime/runtime/socket')
const { ServerClient } = require('../dist/runtime/main/server-client')
const { serverSettings } = require('../dist/runtime/main/server-settings')
const { request } = require('../dist/runtime/cli/common')

// Speak the real wire protocol without connecting to the user's running server.
function connectTo(t, info) {
  const calls = []
  const states = []
  const stderr = t.mock.method(console, 'error', () => {})
  t.mock.method(runtime, 'runtimePaths', () => ({ socket: 'test' }))
  t.mock.method(runtime, 'connectSocket', async () => {
    const [socket, peer] = duplexPair()
    socket.setTimeout = () => {}
    socket.once('close', () => peer.destroy())
    readMessages(peer, ({ id, method }) => {
      calls.push(method)
      if (method === 'server.info' && !info) {
        sendMessage(peer, { id, ok: false, error: 'Unknown terminal server method' })
      } else {
        sendMessage(peer, { id, ok: true, result: method === 'server.info' ? info : [] })
      }
    })
    return socket
  })
  const client = new ServerClient(state => states.push(state), () => {})
  t.after(() => client.dispose())
  return { client, calls, states, stderr }
}

test('compatible builds keep sessions available and show a pending update only in Settings', async t => {
  const other = '17489373cd72'
  const { client, calls, states, stderr } = connectTo(t, { protocolVersion, buildVersion: other })
  await client.connect(true)
  assert.deepEqual(states, [{ status: 'connected', serverBuild: other }])
  assert.deepEqual(await client.request('session.list'), [])
  assert.deepEqual(await request('session.list'), [])
  assert.equal(stderr.mock.callCount(), 0)
  const settings = serverSettings(client.status)
  assert.match(settings.message, /Update pending/)
  assert.ok(settings.detail.includes(other) && settings.detail.includes(buildVersion))
  assert.match(settings.detail, /ends all sessions/)
  assert.deepEqual(calls, ['server.info', 'session.list', 'server.info', 'session.list'])
})

test('matching builds show the current server without an update prompt', async t => {
  const { client } = connectTo(t, { protocolVersion, buildVersion })
  await client.connect(true)
  assert.equal(client.status.error, undefined)
  const settings = serverSettings(client.status)
  assert.match(settings.message, /Up to date/)
  assert.doesNotMatch(settings.detail, /server:stop/)
})

test('incompatible protocols show the restart warning and block normal commands', async t => {
  const { client, calls, stderr } = connectTo(t, { protocolVersion: 2, buildVersion: 'old' })
  await assert.rejects(client.connect(true), /Incompatible Munni server protocol/)
  assert.equal(client.status.status, 'disconnected')
  assert.match(client.status.error, /server:stop/)
  assert.match(serverSettings(client.status).message, /Disconnected/)
  await assert.rejects(request('workspace.list'), /Incompatible Munni server protocol/)
  assert.deepEqual(calls, ['server.info', 'server.info'])
  // Known legacy protocols still allow recovery commands and warn the user.
  assert.deepEqual(await request('session.list'), [])
  assert.match(stderr.mock.calls[0].arguments[0], /Incompatible Munni server protocol/)
})

test('a server without a handshake also gets actionable recovery guidance', async t => {
  const { client } = connectTo(t, undefined)
  await assert.rejects(client.connect(true), /unversioned.*server:stop/)
  assert.equal(client.status.status, 'disconnected')
})

test('only recovery methods are allowed when the old server does not know server.info', async t => {
  const { calls } = connectTo(t, undefined)
  await request('session.list')
  await request('session.read', { sessionId: 'test' })
  await request('session.write', { sessionId: 'test', data: 'save' })
  await assert.rejects(request('session.kill', { sessionId: 'test' }), /unversioned/)
  assert.deepEqual(calls.filter(m => m !== 'server.info'), ['session.list', 'session.read', 'session.write'])
})
