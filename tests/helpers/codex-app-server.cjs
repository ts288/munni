#!/usr/bin/env node
const { createServer } = require('node:http')
const { once } = require('node:events')
const { WebSocketServer } = require('ws')

async function listen(path, receive) {
  const server = createServer()
  const clients = new WebSocketServer({ server })
  clients.on('connection', socket => {
    const reply = frame => socket.send(JSON.stringify(frame))
    socket.on('message', data => receive(JSON.parse(data), reply, socket))
    socket.on('error', () => {})
  })
  server.listen(path)
  await once(server, 'listening')
  return () => {
    for (const client of clients.clients) client.terminate()
    clients.close()
    server.close()
  }
}

// Control the wire order explicitly, including messages in the same read.
async function peer(t, path) {
  const messages = []
  let next
  const stop = await listen(path, (message, send, socket) => {
    const frame = { message, send, socket }
    if (next) {
      next(frame)
      next = undefined
    } else messages.push(frame)
  })
  t.after(stop)
  return async () => messages.shift() ?? new Promise(resolve => { next = resolve })
}

module.exports = { peer }

// The runtime tests launch this file as the CLI. No Codex home, provider,
// network port or real terminal is involved.
if (require.main === module) {
  const [command, flag, address] = process.argv.slice(2)
  if (command !== 'app-server' || flag !== '--listen' || !address.startsWith('unix:///')) process.exit(2)
  const mode = process.env.MOCK_CODEX_MODE
  if (mode === 'ignore-term') process.on('SIGTERM', () => {})
  if (mode === 'exit') process.exit(1)
  let threads = 0
  listen(address.slice('unix://'.length), ({ id, method, params }, send, socket) => {
    if (method === 'initialize') {
      if (mode === 'timeout') return
      return send({ id, result: {} })
    }
    if (method === 'initialized') return
    if (method === 'thread/start' || method === 'thread/resume') {
      const thread = { id: params.threadId ?? 'thread-' + process.pid + '-' + ++threads }
      send({ id, result: { thread } })
      return
    }
    if (method === 'disconnect') return socket.terminate()
    if (method === 'hold') return
    if (method === 'turn/start') {
      send({ method: 'turn/started', params: { threadId: params.threadId } })
    }
    send({ id, result: { pid: process.pid, threadId: params.threadId } })
  }).catch(() => process.exit(3))
}
