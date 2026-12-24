import { chmodSync, existsSync, lstatSync, unlinkSync } from 'node:fs'
import { once } from 'node:events'
import { join } from 'node:path'
import { connectSocket, dataDirectory, isMissingSocket, runtimePaths } from '../runtime/paths'
import { readMessages, sendMessage } from '../runtime/socket'
import type { Response } from '../shared/protocol'
import type { LayoutSnapshot } from '../shared/types'
import { saveLayout } from '../runtime/layout-store'
import { createTerminalServer } from './service'

async function stopServer(path: string) {
  const socket = await connectSocket(path).catch(error => {
    if (!isMissingSocket(error)) throw error
    return null
  })
  if (!socket) {
    console.log('Munni terminal server is stopped')
    return
  }
  let acknowledged = false
  const directory = dataDirectory()
  const hasLayout = () => existsSync(join(directory, 'layout.json'))
  const stop = () => sendMessage(socket, { id: 1, method: 'server.stop', params: undefined })
  socket.setTimeout(3000, () => socket.destroy(new Error('Terminal server did not stop in time')))
  readMessages(socket, message => {
    const reply = message as Response
    if (reply.id === 0) {
      // Upgrade from a server that only kept its layout in memory.
      if (reply.ok && !hasLayout()) {
        try { saveLayout(directory, reply.result as LayoutSnapshot) }
        catch (error) { console.error('Could not save the previous workspace layout', error) }
      }
      return stop()
    }
    if (reply.id === 1 && reply.ok) acknowledged = true
  })
  const closed = once(socket, 'close')
  if (hasLayout()) stop()
  else sendMessage(socket, { id: 0, method: 'layout.snapshot', params: {} })
  await closed
  if (!acknowledged) throw new Error('Terminal server closed without acknowledging shutdown')
  console.log('Munni terminal server stopped')
}

async function serve(path: string) {
  // The launcher holds the platform's advisory lock for the server lifetime.
  // Probe as well in case a previous lock process was stopped independently.
  const existing = await connectSocket(path).catch(error => {
    if (!isMissingSocket(error)) throw error
    return null
  })
  if (existing) {
    existing.destroy()
    return
  }
  try {
    if (!lstatSync(path).isSocket()) throw new Error('Terminal socket path is occupied by a non-socket file')
    unlinkSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const { server, shutdown } = createTerminalServer(dataDirectory())
  server.listen(path)
  await once(server, 'listening')
  chmodSync(path, 0o600)
  process.once('SIGTERM', () => shutdown())
  process.once('SIGINT', () => shutdown())
  console.log(`Terminal server listening at ${path}`)
}

async function main() {
  const { socket } = runtimePaths()
  if (process.argv[2] === '--stop') return stopServer(socket)
  if (process.argv[2] === '--serve') return serve(socket)
  throw new Error('Start the terminal server through Munni. Use --stop to shut it down.')
}

void main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
