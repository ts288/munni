import { spawn } from 'node:child_process'
import { accessSync, constants, readdirSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

const disabled = [
  'hooks',
  'apps',
  'plugins',
  'shell_tool',
  'unified_exec',
  'view_image',
  'memories',
  'multi_agent',
  'multi_agent_v2',
  'image_generation',
  'remote_plugin',
  'tool_suggest',
  'goals',
  'model_catalog_lookup',
  'send_message_to_user_async',
  'default_mode_request_user_input',
]
export function codexEnvironment(env = process.env) {
  return Object.fromEntries(
    ['HOME', 'PATH', 'TMPDIR', 'LANG', 'CODEX_HOME', 'USER', 'SystemRoot']
      .filter((key) => env[key])
      .map((key) => [key, env[key]!])
  )
}

// Finder launches can omit Homebrew and nvm from PATH. Resolve the CLI
// without starting a login shell or importing the parent terminal environment.
function launchEnvironment() {
  const env = codexEnvironment()
  const dirs = (env.PATH ?? '').split(delimiter).filter((dir) => isAbsolute(dir) && !dir.includes('/node_modules/.bin'))
  dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin')
  const nvm = env.HOME && join(env.HOME, '.nvm/versions/node')
  if (nvm) {
    try {
      const versions = readdirSync(nvm).filter((n) => /^v\d+\.\d+\.\d+$/.test(n))
      for (const version of versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true })))
        dirs.push(join(nvm, version, 'bin'))
    } catch {
      /* nvm is optional */
    }
  }
  for (const dir of dirs) {
    try {
      accessSync(join(dir, 'codex'), constants.X_OK)
    } catch {
      continue
    }
    return { ...env, PATH: [dir, ...new Set(dirs)].join(delimiter) }
  }
  throw new CodexAppError({ stage: 'launch', reason: 'cli-not-found' })
}

// Error messages may quote prompts, credentials, paths or the entire RPC request.
// Only carry known categories and numeric codes out of the private transport.
function errorHint(message: unknown) {
  if (typeof message !== 'string' || !message) return
  const os = /\bos error (\d{1,5})\b/i.exec(message)
  if (os) return 'os-error-' + os[1]
  const known = [
    'permission denied', 'operation not permitted', 'no such file or directory',
    'database is locked', 'database is busy', 'readonly database', 'no rollout found',
    'thread not found', 'thread not loaded', 'invalid params', 'invalid request', 'invalid type',
    'missing field', 'unknown field', 'unknown variant', 'method not found', 'unknown feature',
    'unexpected argument', 'unauthorized', 'forbidden', 'timed out', 'broken pipe', 'message too large',
  ]
  const text = message.toLowerCase()

  return known.find(phrase => text.includes(phrase))?.replaceAll(' ', '-') ?? 'unclassified'
}

export class CodexAppError extends Error {
  constructor(readonly diagnostic: Record<string, string | number | undefined>) {
    super('Codex App Server unavailable')
  }
}

type Purpose = 'history' | 'prediction'

function launch(cwd: string, purpose: Purpose) {
  return spawn(
    'codex',
    [
      'app-server',
      '--stdio',
      '--log-dir',
      cwd,
      ...disabled.flatMap((f) => ['--disable', f]),
      '-c',
      // Codex merges tables with the user's config. Supply a disabled stdio
      // entry with an empty command so this also works without a local node_repl.
      purpose === 'prediction' ? 'mcp_servers={node_repl={enabled=false,command=""}}' : 'mcp_servers={}',
      '-c',
      'agents.max_depth=0',
      '-c',
      'notify=[]',
      '-c',
      'web_search="disabled"',
      '-c',
      'analytics.enabled=false',
      '-c',
      'history.persistence="none"',
      '-c',
      'project_doc_max_bytes=0',
    ],
    { cwd, env: launchEnvironment(), stdio: 'pipe', detached: process.platform !== 'win32' }
  )
}

export interface Rpc {
  cwd: string
  request(method: string, params: object): Promise<any>
  onEvent: (method: string, params: any) => void
}

type Pending = Pick<PromiseWithResolvers<any>, 'resolve' | 'reject'> & { method: string }

// Each connection has one handshake and its own request IDs. The caller owns
// the process lifetime, including whether or not to reuse it between reads.
export class CodexApp implements Rpc {
  private readonly child
  private readonly pending = new Map<number, Pending>()
  private nextId = 0
  private stage = 'initialize'
  private stderr = ''
  private failure?: CodexAppError
  readonly ready: Promise<void>
  onEvent: Rpc['onEvent'] = () => {}

  constructor(
    readonly cwd: string,
    private onFailure?: (error: CodexAppError) => void,
    purpose: Purpose = 'history'
  ) {
    this.child = launch(cwd, purpose)
    const child = this.child
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4096)
    })
    child.stderr.on('error', () => { /* diagnostics are optional */ })
    child.on('error', (error: NodeJS.ErrnoException) => this.close('spawn', { stage: 'launch', code: error.code }))
    child.on('close', (code, signal) => this.close('exit', { exitCode: code ?? undefined, signal: signal ?? undefined }))
    child.stdin.on('error', (error: NodeJS.ErrnoException) => this.close('stdin', { code: error.code }))
    child.stdout.on('error', (error: NodeJS.ErrnoException) => this.close('stdout', { code: error.code }))

    // Codex frames JSON with LF. Node 24 readline also splits on U+2028/U+2029,
    // which are valid unescaped characters inside a JSON string.
    let partial = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      let start = 0
      for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
        try {
          this.receive(JSON.parse(partial + chunk.slice(start, end)))
        } catch {
          this.close('invalid-response')
        }
        if (this.closed) return
        partial = ''
        start = end + 1
      }
      partial += chunk.slice(start)
    })

    this.ready = this.request('initialize', {
      clientInfo: { name: 'munni', version: '1' },
      capabilities: { experimentalApi: true },
    }, AbortSignal.timeout(12000)).then(() => {
      child.stdin.write('{"method":"initialized"}\n')
    })
    this.ready.catch(error => {
      this.close('initialization-failed', error instanceof CodexAppError ? error.diagnostic : {})
    })
  }

  get closed() { return !!this.failure }

  private receive(m: any) {
    // Never fulfill interactive requests, approval prompts or dynamic tools.
    if (m.method && m.id !== undefined) return this.close('server-request')
    if (m.method) return this.onEvent(m.method, m.params)
    const pending = this.pending.get(m.id)
    if (!pending) return // A late reply to a cancelled read.
    if (m.error) {
      pending.reject(new CodexAppError({
        stage: pending.method, reason: 'rpc',
        rpcCode: Number.isSafeInteger(m.error.code) ? m.error.code : undefined,
        hint: errorHint(m.error.message),
      }))
    } else pending.resolve(m.result)
  }

  async request(method: string, params: object, signal?: AbortSignal) {
    if (this.failure) throw this.failure
    signal?.throwIfAborted()
    const id = ++this.nextId
    const { promise, resolve, reject } = Promise.withResolvers<any>()
    const abort = () => {
      const reason = signal?.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'
      this.pending.delete(id)
      reject(new CodexAppError({ stage: method, reason }))
      // A stalled server can be replaced once no other window is waiting.
      if (reason === 'timeout' && !this.pending.size) this.close(reason)
    }
    this.pending.set(id, { method, resolve, reject })
    signal?.addEventListener('abort', abort, { once: true })
    const send = () => {
      if (this.closed || !this.pending.has(id)) return
      this.stage = method
      this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    }
    try {
      if (method === 'initialize') send()
      else void this.ready.then(send).catch(reject)
      return await promise
    } finally {
      signal?.removeEventListener('abort', abort)
      this.pending.delete(id)
    }
  }

  close(reason = 'cancelled', details: CodexAppError['diagnostic'] = {}) {
    if (this.failure) return
    if (this.stderr) details.stderr = errorHint(this.stderr.trimEnd().split('\n').at(-1))
    const error = new CodexAppError({ stage: this.stage, reason, ...details })
    this.failure = error
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
    this.onFailure?.(error)
    const child = this.child
    child.stdin.destroy()
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL')
      } catch {
        child.kill()
      }
    }
  }
}

export async function verifyIsolation(rpc: Rpc) {
  const { config } = await rpc.request('config/read', {})
  if (
    disabled.some((f) => config?.features?.[f] !== false) ||
    config.web_search !== 'disabled' ||
    Object.values(config.mcp_servers ?? {}).some((s: any) => s?.enabled !== false) ||
    config.agents?.max_depth !== 0 ||
    config.notify?.length
  )
    return false
  const mcp = await rpc.request('mcpServerStatus/list', {})
  if (!Array.isArray(mcp.data) || mcp.nextCursor) return false
  if (!mcp.data.length) return true
  // Codex can list a configured server even when it was never started.
  const [server] = mcp.data
  return (
    mcp.data.length === 1 &&
    server?.name === 'node_repl' &&
    config.mcp_servers?.node_repl?.enabled === false &&
    server.runtimeStatus == null &&
    server.serverInfo == null &&
    server.serverCapabilities == null &&
    server.toolsError == null &&
    server.tools != null &&
    typeof server.tools === 'object' &&
    !Array.isArray(server.tools) &&
    Object.keys(server.tools).length === 0 &&
    Array.isArray(server.resources) && server.resources.length === 0 &&
    Array.isArray(server.resourceTemplates) && server.resourceTemplates.length === 0
  )
}
