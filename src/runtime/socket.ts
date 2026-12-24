import { StringDecoder } from 'node:string_decoder'
import type { Socket } from 'node:net'
import type { Request, Response, ServerEvent } from '../shared/protocol'

export const buildVersion: string = require('../build-version.json')

const maxFrame = 4 * 1024 * 1024

export function readMessages(socket: Socket, receive: (message: unknown) => void) {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  let parsing = false
  socket.on('data', (chunk: Buffer) => {
    pending += decoder.write(chunk)
    // A synchronous transport can deliver the next response during receive().
    // The outer loop will consume those bytes after the current frame.
    if (parsing) return
    parsing = true
    let start = 0
    try {
      for (let end = pending.indexOf('\n'); end !== -1; end = pending.indexOf('\n', start)) {
        if (end - start > maxFrame) throw new Error('Message exceeds size limit')
        receive(JSON.parse(pending.slice(start, end)))
        if (socket.destroyed) return
        start = end + 1
      }
      pending = pending.slice(start)
      if (pending.length > maxFrame) throw new Error('Message exceeds size limit')
    } catch {
      socket.destroy()
    } finally {
      parsing = false
    }
  })
}

export function sendMessage(socket: Socket, message: Request | Response | ServerEvent) {
  if (socket.destroyed) return
  if (socket.writableLength > 8 * 1024 * 1024) {
    socket.destroy()
    return
  }
  const payload = JSON.stringify(message)
  if ('ok' in message && payload.length > maxFrame) {
    socket.write(JSON.stringify({ id: message.id, ok: false, error: 'Response exceeds the size limit' }) + '\n')
    return
  }
  socket.write(payload + '\n')
}
