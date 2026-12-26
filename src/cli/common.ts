import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { connectSocket, runtimePaths } from '../runtime/paths'
import { readMessages, sendMessage } from '../runtime/socket'
import { checkServer, type ServerInfo, type Methods, type Request, type Response } from '../shared/protocol'

export class UsageError extends Error {}

export async function request<M extends keyof Methods>(method: M, params: Methods[M][0]): Promise<Methods[M][1]> {
  const { socket: path } = runtimePaths()
  const socket = await connectSocket(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      throw new Error(`Access to ${path} denied (${error.code}). Check socket permissions and the agent's command rules for this munni command.`)
    }
    throw new Error(`Cannot connect to the terminal server at ${path}. Start Munni and verify MUNNI_RUNTIME_DIR. (${error.message})`)
  })
  try {
    return await new Promise((resolve, reject) => {
      socket.once('error', reject)
      socket.once('close', () => reject(new Error('Terminal server closed the connection')))
      socket.setTimeout(5000, () => reject(new Error('Terminal server did not respond')))
      readMessages(socket, message => {
        const response = message as Response
        if (response.id === 0) {
          try {
            const info = response.ok ? response.result as ServerInfo | undefined : undefined
            checkServer(info)
          } catch (error) {
            // Keep older servers' recovery operations available so
            // users can inspect and save existing work before a server upgrade.
            const legacy = response.ok
              ? response.result === undefined || [1, 2].includes((response.result as ServerInfo)?.protocolVersion)
              : response.error === 'Unknown terminal server method'
            if (!legacy || !['session.list', 'session.read', 'session.write'].includes(method)) return reject(error)
            console.error('munni: ' + (error as Error).message)
          }
          // Only a subscribed inbox wait may exceed the normal RPC timeout.
          const command = { id: 1, method, params } as Request
          if (command.method === 'inbox.wait') socket.setTimeout(command.params.timeout * 1000 + 5000)
          sendMessage(socket, command)
          return
        }
        if (response.id !== 1) return
        if (response.ok) resolve(response.result as Methods[M][1])
        else if (response.error === 'Unknown terminal server method') {
          reject(new Error('The running terminal server does not support this command. Restart it after saving active work.'))
        } else reject(new Error(response.error))
      })
      sendMessage(socket, { id: 0, method: 'server.info', params: undefined })
    })
  } finally {
    socket.destroy()
  }
}

export const maxInput = 512 * 1024

export async function readInput(stream: NodeJS.ReadableStream = process.stdin, limit = maxInput) {
  if (stream === process.stdin && process.stdin.isTTY) throw new UsageError('Pipe or redirect input when using --stdin')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    size += bytes.length
    if (size > limit) throw new UsageError(`Input exceeds ${limit / 1024} KiB`)
    chunks.push(bytes)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export const boolean = { type: 'boolean' } as const
export const string = { type: 'string' } as const

export function parse(args: string[], options: NonNullable<Parameters<typeof parseArgs>[0]>['options']): { values: Record<string, string | boolean | undefined>; positionals: string[] } {
  try {
    return parseArgs({ args, options, allowPositionals: true })
  } catch (error) {
    throw new UsageError((error as Error).message)
  }
}

export function pathOption(value: unknown) {
  if (typeof value !== 'string') return undefined
  if (!value) throw new UsageError('Directory cannot be empty')
  const path = resolve(value)
  return existsSync(path) ? realpathSync(path) : path
}

export function parseRevision(value: unknown) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new UsageError('Supply --revision <number> from the version you reviewed.')
  }
  return Number(value)
}
