import type { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { connectSocket, isMissingSocket, runtimePaths } from '../runtime/paths'
import { readMessages, sendMessage } from '../runtime/socket'
import { checkServer, type Methods, type Request, type Response, type ServerEvent } from '../shared/protocol'
import type { ConnectionState } from '../shared/types'

interface Pending {
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timeout: NodeJS.Timeout
}

export class ServerClient {
  private socket?: Socket
  private connecting?: Promise<void>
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
      return this.connecting
    }
    this.updateStatus({ status: 'connecting' })
    this.connecting = this.open().catch((error: Error) => {
      this.updateStatus({ status: 'disconnected', error: error.message })
      if (startServer) throw error
    }).finally(() => { this.connecting = undefined })
    return this.connecting
  }

  private async open() {
    const paths = runtimePaths()
    const attempts = 25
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
            reject(new Error('Terminal server disconnected'))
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
          const info = await this.request('server.info', undefined).catch(error => {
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
        if (attempt + 1 < attempts) await delay(120)
      }
    }
    if (!this.disposed) {
      throw new Error(`Could not connect to the terminal server. See ${paths.log}`)
    }
  }

  request<M extends keyof Methods>(method: M, params: Methods[M][0]): Promise<Methods[M][1]> {
    const socket = this.socket
    if (!socket || socket.destroyed || (method !== 'server.info' && this.state.status !== 'connected')) return Promise.reject(new Error('Terminal server is disconnected'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Terminal server timed out: ${method}`))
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
