import { spawn } from 'node:child_process'
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { connectSocket, isMissingSocket, removeNpmPrefix, runtimePaths } from '../runtime/paths'
import { readMessages, sendMessage } from '../runtime/socket'
import { checkServer, type Methods, type Request, type Response, type ServerEvent } from '../shared/protocol'
import type { ConnectionState } from '../shared/types'

interface Pending {
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timeout: NodeJS.Timeout
}

// The request left the client, but its outcome is unknown. Callers must not
// treat a lost reply as evidence that a non-idempotent write failed.
export class LostServerReply extends Error {}

export class ServerClient {
  private socket?: Socket
  private connecting?: Promise<void>
  private allowLaunch = false
  private disposed = false
  private nextId = 0
  private readonly pending = new Map<number, Pending>()
  private state: ConnectionState = { status: 'connecting' }

  get status() { return this.state }

  constructor(
    private readonly onStatus: (state: ConnectionState) => void,
    private readonly onEvent: (event: ServerEvent) => void,
  ) {}

  private updateStatus(next: ConnectionState) {
    const { status, error, serverBuild } = this.state
    if (status === next.status && error === next.error && serverBuild === next.serverBuild) return
    this.state = next
    this.onStatus(next)
  }

  connect(startServer: boolean) {
    if (this.socket || this.disposed) return Promise.resolve()
    if (this.connecting) {
      // Reopening a window may race a passive reconnect after server exit.
      this.allowLaunch ||= startServer
      return this.connecting
    }
    this.allowLaunch = startServer
    this.updateStatus({ status: 'connecting' })
    this.connecting = this.open().catch((error: Error) => {
      this.updateStatus({ status: 'disconnected', error: error.message })
      if (startServer) throw error
    }).finally(() => { this.connecting = undefined })
    return this.connecting
  }

  private async open() {
    const paths = runtimePaths()
    let startupError: (() => string | undefined) | undefined
    let attempts = 25
    for (let attempt = 0; attempt < attempts && !this.disposed; attempt++) {
      try {
        const socket = await connectSocket(paths.socket)
        if (this.disposed) {
          socket.destroy()
          return
        }
        this.socket = socket
        socket.on('error', () => socket.destroy())
        socket.on('close', () => {
          const established = this.state.status === 'connected'
          this.socket = undefined
          for (const { reject, timeout } of this.pending.values()) {
            clearTimeout(timeout)
            reject(new LostServerReply('Terminal server disconnected'))
          }
          this.pending.clear()
          if (established && !this.disposed) {
            this.updateStatus({ status: 'disconnected' })
            void this.connect(false)
          }
        })
        readMessages(socket, message => {
          const frame = message as Response | ServerEvent
          if ('event' in frame) {
            if (this.state.status === 'connected') this.onEvent(frame)
            return
          }
          const pending = this.pending.get(frame.id)
          if (!pending) return
          this.pending.delete(frame.id)
          clearTimeout(pending.timeout)
          if (frame.ok) pending.resolve(frame.result)
          else pending.reject(new Error(frame.error))
        })
        try {
          // Older terminal servers have no desktop capability file.
          let desktop: string | undefined
          try { desktop = JSON.parse(readFileSync(paths.socket + '.desktop', 'utf8')) }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
          const info = await this.request('server.info', desktop ? { desktop } : undefined).catch(error => {
            // Servers predating the handshake need the same recovery instructions.
            if (error.message === 'Unknown terminal server method') return undefined
            throw error
          })
          const { buildVersion } = checkServer(info)
          if (!this.disposed) this.updateStatus({ status: 'connected', serverBuild: buildVersion })
          return
        } catch (error) {
          socket.destroy()
          throw error
        }
      } catch (error) {
        if (!isMissingSocket(error)) throw error
        if (this.allowLaunch && !startupError) {
          startupError = this.launch(paths)
          attempts = attempt + 25
        }
        if (attempt + 1 < attempts) await delay(120)
      }
    }
    if (!this.disposed) {
      const cause = startupError?.()
      throw new Error(cause
        ? `Could not start the terminal server: ${cause} (log: ${paths.log})`
        : `Could not connect to the terminal server. See ${paths.log}`)
    }
  }

  private launch(paths: ReturnType<typeof runtimePaths>) {
    const node = process.env.npm_node_execpath || process.execPath
    const server = join(__dirname, '../server/index.js')
    const env = { ...process.env }
    removeNpmPrefix(env)
    if (node === process.execPath) env.ELECTRON_RUN_AS_NODE = '1'
    // A stopping server releases its socket before its PTY cleanup releases
    // the process lock. Allow the replacement to wait through that interval.
    const [command, ...args] = process.platform === 'darwin'
      ? ['/usr/bin/lockf', '-ks', '-t', '2', paths.lock, node, server, '--serve']
      : ['flock', '-w', '2', '-o', paths.lock, node, server, '--serve']
    let spawnError: string | undefined
    let logStart: number
    const log = openSync(paths.log, 'a', 0o600)
    try {
      logStart = fstatSync(log).size
      const child = spawn(command, args, {
        env, cwd: '/', detached: true, stdio: ['ignore', log, log],
      })
      child.once('error', error => { spawnError = error.message })
      child.unref()
    } finally {
      closeSync(log)
    }

    return () => {
      if (spawnError) return spawnError
      // Read only the new startup output. Older runs may have failed for a different reason.
      try {
        const file = openSync(paths.log, 'r')
        try {
          const buffer = Buffer.alloc(8192)
          const bytes = readSync(file, buffer, 0, buffer.length, logStart)
          return buffer.toString('utf8', 0, bytes).split('\n')
            .find(line => /^(Error|Error \[\w+\]|lockf|flock): /.test(line))
        } finally {
          closeSync(file)
        }
      } catch {
        return undefined
      }
    }
  }

  request<M extends keyof Methods>(method: M, params: Methods[M][0]): Promise<Methods[M][1]> {
    const socket = this.socket
    if (!socket || socket.destroyed || (method !== 'server.info' && this.state.status !== 'connected')) return Promise.reject(new Error('Terminal server is disconnected'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id)
        reject(new LostServerReply(`Terminal server timed out: ${method}`))
        if (method !== 'task.get') socket.destroy()
      }, 5000)
      this.pending.set(id, { resolve: result => resolve(result as Methods[M][1]), reject, timeout })
      sendMessage(socket, { id, method, params } as Request)
    })
  }

  dispose() {
    this.disposed = true
    this.socket?.destroy()
  }
}
