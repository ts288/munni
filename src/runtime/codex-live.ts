import { createConnection } from 'node:net'
import WebSocket from 'ws'
import { CodexAppError } from './codex-app'

type RequestId = number | string
export interface CodexEvent {
  method: string
  params: Record<string, unknown>
  id?: RequestId
}

type Pending = Pick<PromiseWithResolvers<unknown>, 'resolve' | 'reject'>

function failure(reason: string, rpcCode?: number) {
  // Never surface raw server messages, handshake URLs or request parameters.
  return new CodexAppError({ stage: 'live', reason, rpcCode })
}

// A connection owns both ID spaces. Server requests can have the same ID as
// our own calls, including a call that has not received its response yet.
export class CodexLive {
  private readonly ws: WebSocket
  private readonly initialized = Promise.withResolvers<void>()
  readonly ready = this.initialized.promise
  private readonly pending = new Map<number, Pending>()
  private readonly requests = new Map<RequestId, CodexEvent>()
  private nextId = 0
  private error?: CodexAppError

  constructor(
    path: string,
    private readonly onEvent: (event: CodexEvent) => void,
    private readonly onClose: (error: CodexAppError) => void,
    timeout = 12_000
  ) {
    // Supply the Unix path directly. URL parsing would escape spaces and
    // interpret ':' in the runtime directory as a path separator.
    const ws = this.ws = new WebSocket('ws://localhost/', {
      createConnection: () => createConnection({ path }),
      perMessageDeflate: false,
    })
    const timer = setTimeout(() => this.close(failure('initialize-timeout')), timeout)
    const clear = () => clearTimeout(timer)
    void this.ready.then(clear, clear)
    ws.on('error', () => this.close(failure('transport')))
    ws.once('close', () => this.close(failure('disconnected')))
    ws.on('message', (data, binary) => {
      if (this.error) return
      try {
        if (binary) throw failure('invalid-message')
        this.receive(JSON.parse(data.toString()))
      } catch {
        this.close(failure('invalid-message'))
      }
    })
    ws.once('open', async () => {
      try {
        await this.call('initialize', {
          clientInfo: { name: 'munni', version: '1' },
          capabilities: { experimentalApi: true },
        })
        this.send({ method: 'initialized' })
        this.initialized.resolve()
      } catch {
        this.close(failure('initialize'))
      }
    })
  }

  private receive(message: any) {
    const { method, id, params, result, error } = message
    if ('method' in message) {
      if (typeof method !== 'string' || !method ||
          (id !== undefined && typeof id !== 'string' && !Number.isSafeInteger(id))) {
        throw failure('invalid-message')
      }
      const event: CodexEvent = { method, params: params ?? {} }
      if (id !== undefined) {
        if (this.requests.has(id)) return
        event.id = id
        this.requests.set(id, event)
      } else if (method === 'serverRequest/resolved') {
        const request = this.requests.get(params.requestId)
        if (request && request.params.threadId === params.threadId) this.requests.delete(params.requestId)
      }
      this.onEvent(event)
      return
    }

    const pending = this.pending.get(id)
    if (!pending) return // Late reply to a cancelled call.
    this.pending.delete(id)
    if (error) pending.reject(failure('rpc', Number.isSafeInteger(error.code) ? error.code : undefined))
    else if ('result' in message) pending.resolve(result)
    else pending.reject(failure('invalid-response'))
  }

  private send(message: object) {
    if (this.error) throw this.error
    try {
      this.ws.send(JSON.stringify(message), error => {
        if (error) this.close(failure('write'))
      })
    } catch {
      throw failure('write')
    }
  }

  private async call(method: string, params: object, signal?: AbortSignal) {
    if (this.error) throw this.error
    if (signal?.aborted) throw failure('cancelled')
    const id = ++this.nextId
    const { promise, resolve, reject } = Promise.withResolvers<unknown>()
    const abort = () => {
      this.pending.delete(id)
      reject(failure(signal?.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'))
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      this.send({ id, method, params })
      this.pending.set(id, { resolve, reject })
      return await promise
    } finally {
      signal?.removeEventListener('abort', abort)
      this.pending.delete(id)
    }
  }

  async request(method: string, params: object, signal = AbortSignal.timeout(30_000)) {
    await this.ready
    return this.call(method, params, signal)
  }

  // Accept only the original request object on the connection that saw it.
  // Sending is not confirmation that Codex accepted the decision.
  respond(request: CodexEvent, result: object) {
    if (request.id === undefined || this.requests.get(request.id) !== request) throw failure('stale-request')
    this.requests.delete(request.id)
    this.send({ id: request.id, result })
  }

  close(error = failure('closed')) {
    if (this.error) return
    this.error = error
    this.initialized.reject(error)
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
    this.requests.clear()
    this.ws.terminate()
    this.onClose(error)
  }
}
