import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readlinkSync, realpathSync, rmdirSync, unlinkSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { CodexAppError } from '../runtime/codex-app'
import { CodexLive, type CodexEvent } from '../runtime/codex-live'
import { removeNpmPrefix, reserveCodexSocket } from '../runtime/paths'

export interface CodexLaunch {
  executable: string
  cwd: string
  env?: NodeJS.ProcessEnv
}

function failure(reason: string) {
  return new CodexAppError({ stage: 'runtime', reason })
}

function environment(source = process.env) {
  const env = { ...source }
  // The server can outlive the pane that requested it. Only a thread's
  // shell_environment_policy may identify a particular terminal.
  for (const key of ['MUNNI_SESSION_ID', 'MUNNI_PANE_ID', 'MUNNI_TAB_ID', 'MUNNI_TASK_ID',
    'MUNNI_QUICK_SESSION', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'ELECTRON_RUN_AS_NODE']) delete env[key]
  removeNpmPrefix(env)
  return env
}

function entry(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })
}

function sameFile(a: Stats, b?: Stats) {
  return a.dev === b?.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs && a.uid === b.uid
}

function privateDirectory(info: Stats | undefined): info is Stats {
  return !!info?.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700
}

interface Endpoint {
  address: string
  socket: Stats
  alias?: { link: Stats; parent: Stats; lock: Stats }
}

function sameEndpoint(previous: Endpoint, current?: Endpoint) {
  if (!current || previous.address !== current.address || !sameFile(previous.socket, current.socket)) return false
  const a = previous.alias
  const b = current.alias
  if (!a || !b) return a === b
  return sameFile(a.link, b.link) && sameFile(a.parent, b.parent) && sameFile(a.lock, b.lock)
}

// Codex 0.180.0 publishes a symlink to a short pathname derived from the
// canonical requested address. Never discover the destination by following
// the link: a different socket in the same user's daemon directory may be live.
function reserveEndpoint() {
  const path = reserveCodexSocket()
  const directory = dirname(path)
  const owner = lstatSync(directory)
  if (!privateDirectory(owner) || entry(path)) throw failure('socket-occupied')
  const canonical = join(realpathSync(directory), basename(path))
  const daemon = join(realpathSync('/tmp'), 'codex-daemon-' + owner.uid)
  const target = join(daemon, createHash('sha256').update(canonical).digest('hex'))
  const lockPath = target + '.lock'
  const parent = entry(daemon)
  let observed: Endpoint | undefined

  function ownsDirectory() {
    const current = entry(directory)
    return privateDirectory(current) && sameFile(owner, current)
  }

  function validLock(lock?: Stats): lock is Stats {
    return !!lock?.isFile() && lock.uid === owner.uid && lock.nlink === 1 && lock.size === 0 && !(lock.mode & 0o022)
  }

  function inspect(): Endpoint | undefined {
    if (!ownsDirectory()) throw failure('socket-occupied')
    const link = entry(path)
    if (!link) return
    if (link.uid !== owner.uid || link.nlink !== 1) throw failure('socket-occupied')
    if (link.isSocket()) return { address: path, socket: link }
    if (!link.isSymbolicLink() || readlinkSync(path) !== target) throw failure('socket-occupied')
    const current = entry(daemon)
    if (!privateDirectory(current) || (parent && !sameFile(parent, current))) throw failure('socket-occupied')
    const socket = entry(target)
    const lock = entry(lockPath)
    if (!socket?.isSocket() || socket.uid !== owner.uid || socket.nlink !== 1 ||
        (socket.mode & 0o777) !== 0o600 || !validLock(lock)) throw failure('socket-occupied')
    return { address: target, socket, alias: { link, parent: current, lock } }
  }

  function verify() {
    const current = inspect()
    if (observed && !sameEndpoint(observed, current)) throw failure('socket-replaced')
    observed ??= current
    return observed
  }

  function cleanupTarget({ alias, socket }: Endpoint) {
    if (!alias) return
    const current = entry(daemon)
    if (!privateDirectory(current) || !sameFile(alias.parent, current)) return
    const remaining = entry(target)
    if (remaining?.isSocket() && remaining.nlink === 1 && sameFile(socket, remaining)) unlinkSync(target)
    const lock = entry(lockPath)
    if (!entry(target) && validLock(lock) && sameFile(alias.lock, lock)) unlinkSync(lockPath)
  }

  function cleanup() {
    try {
      if (!ownsDirectory()) return
      if (observed) {
        const { alias, socket } = observed
        const local = entry(path)
        if (local && sameFile(alias?.link ?? socket, local) && local.nlink === 1 &&
            (alias ? local.isSymbolicLink() && readlinkSync(path) === target : local.isSocket())) unlinkSync(path)
        cleanupTarget(observed)
      }
      rmdirSync(directory)
    } catch {
      // A replaced or nonempty directory is not ours to remove recursively.
    }
  }

  try {
    if ((parent && !privateDirectory(parent)) || entry(target) || entry(lockPath)) throw failure('socket-occupied')
  } catch (error) {
    cleanup()
    throw error
  }
  return { remote: 'unix://' + path, verify, cleanup }
}

// Only signal the child of this generation. Never look up a PID by name.
function launch(
  options: CodexLaunch, timeout: number, grace: number,
  receive: (event: CodexEvent) => void, disconnected: () => void
) {
  if (!isAbsolute(options.executable) || !isAbsolute(options.cwd)) throw failure('invalid-launch')
  const { remote, verify, cleanup } = reserveEndpoint()
  let live: CodexLive | undefined
  let stopping = false
  const exited = Promise.withResolvers<void>()

  let proc: ChildProcess
  try {
    proc = spawn(options.executable, ['app-server', '--listen', remote], {
      cwd: options.cwd, env: environment(options.env), stdio: 'ignore',
    })
  } catch {
    cleanup()
    throw failure('spawn')
  }
  proc.on('error', disconnected)
  proc.once('close', () => {
    exited.resolve()
    disconnected()
  })

  async function connect() {
    const deadline = Date.now() + timeout
    while (!stopping && Date.now() < deadline) {
      const endpoint = verify()
      if (endpoint) {
        live = new CodexLive(endpoint.address, receive, disconnected, Math.max(1, deadline - Date.now()))
        await live.ready
        verify()
        return live
      }
      await delay(15)
    }
    throw failure(stopping ? 'closed' : 'listen-timeout')
  }

  async function stop() {
    stopping = true
    live?.close()
    const running = () => proc.pid && proc.exitCode === null && proc.signalCode === null
    if (running()) {
      // Codex itself unlinks its target on SIGTERM, even if replaced.
      // Skip its cleanup handler when the original binding cannot be verified.
      let graceful = false
      try { graceful = !!verify() } catch { /* Keep unknown entries intact. */ }
      proc.kill(graceful ? 'SIGTERM' : 'SIGKILL')
    }
    const timer = setTimeout(() => {
      if (running()) proc.kill('SIGKILL')
    }, grace)
    await exited.promise
    clearTimeout(timer)
    cleanup()
  }
  const ready = connect().catch(error => {
    throw error instanceof CodexAppError ? error : failure('initialize')
  })
  return { remote, ready, stop }
}

export interface CodexSession {
  readonly groupId: string
  readonly generation: number
  readonly sessionId: string
  readonly threadId?: string
  /** For the verified local launcher only. Never include it in layout or GUI data. */
  readonly ready: Promise<string>
}

interface Member extends CodexSession {
  threadId?: string
  resuming?: string
  abort: AbortController
  opening?: boolean
  listeners: Set<(event: CodexEvent) => void>
}

interface Group {
  id: string
  generation: number
  taskId?: string
  members: Set<Member>
  retiring?: Promise<void>
  server: ReturnType<typeof launch>
  early: Map<string, CodexEvent[]>
}

interface RuntimeOptions {
  onActive?: (active: boolean) => void
  onDisconnect?: (session: CodexSession) => void
  timeout?: number
  grace?: number
}

function eventThread({ params }: CodexEvent) {
  const thread = params.thread as { id?: string } | undefined
  const id = params.threadId ?? thread?.id
  return typeof id === 'string' ? id : undefined
}

// Only the terminal server creates members, after verifying the caller.
// A session handle is also a lease: a late completion cannot act on a new
// Codex invocation in a still-running shell.
export class CodexRuntime {
  private readonly groups = new Map<string, Group>()
  private readonly sessions = new Map<string, Member>()
  private readonly threads = new Map<string, Member>()
  private readonly recipients = new WeakMap<CodexEvent, Member>()
  private readonly closing = new Set<Promise<void>>()
  private generation = 0
  private stopped = false

  constructor(private readonly options: RuntimeOptions = {}) {}

  session(sessionId: string): CodexSession | undefined { return this.sessions.get(sessionId) }
  owner(threadId: string): CodexSession | undefined { return this.threads.get(threadId) }

  // An explicit group ID is for restoring a saved group. Live workers use join
  // so they cannot silently restart a missing main with their own environment.
  start(sessionId: string, options: CodexLaunch, groupId: string = randomUUID()): CodexSession {
    if (this.stopped || this.sessions.has(sessionId)) throw failure('session-unavailable')
    const existing = this.groups.get(groupId)
    if (existing) return this.add(existing, sessionId)
    const generation = ++this.generation
    const disconnect = () => {
      if (this.groups.get(groupId) === group) void this.retire(group, true)
    }
    let server
    try {
      server = launch(options, this.options.timeout ?? 12_000, this.options.grace ?? 1000,
        event => this.receive(group, event), disconnect)
    } catch (error) {
      throw error instanceof CodexAppError ? error : failure('launch')
    }
    const group: Group = { id: groupId, generation, members: new Set(), server, early: new Map() }
    this.groups.set(groupId, group)
    void server.ready.catch(disconnect)
    return this.add(group, sessionId)
  }

  join(sessionId: string, owner: Pick<CodexSession, 'groupId' | 'generation'>): CodexSession {
    const group = this.groups.get(owner.groupId)
    if (!group || group.generation !== owner.generation || this.sessions.has(sessionId)) throw failure('group-unavailable')
    return this.add(group, sessionId)
  }

  private add(group: Group, sessionId: string) {
    // Reserve synchronously, before awaiting either the socket or handshake.
    const ready = group.server.ready.then(() => {
      this.current(member)
      return group.server.remote
    })
    const member: Member = {
      sessionId, groupId: group.id, generation: group.generation, ready,
      abort: new AbortController(), listeners: new Set(),
    }
    group.members.add(member)
    this.sessions.set(sessionId, member)
    if (this.sessions.size === 1) this.options.onActive?.(true)
    // A PTY can exit before its launcher begins waiting.
    void ready.catch(() => {})
    return member
  }

  private current(session: CodexSession) {
    const group = this.groups.get(session.groupId)
    const member = this.sessions.get(session.sessionId)
    if (!group || member !== session || group.generation !== session.generation) throw failure('expired-session')
    return { group, member }
  }

  bindTask(session: CodexSession, rootTaskId: string) {
    const { group } = this.current(session)
    if (!rootTaskId || (group.taskId && group.taskId !== rootTaskId) ||
        [...this.groups.values()].some(other => other !== group && other.taskId === rootTaskId)) {
      throw failure('task-mismatch')
    }
    group.taskId = rootTaskId
  }

  task(session: CodexSession) { return this.current(session).group.taskId }

  // Observers can come and go without changing the App Server subscription.
  subscribe(session: CodexSession, listener: (event: CodexEvent) => void) {
    const { listeners } = this.current(session).member
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  private receive(group: Group, event: CodexEvent) {
    if (this.groups.get(group.id) !== group) return
    const id = eventThread(event)
    if (!id) return
    const member = this.threads.get(id)
    if (member && group.members.has(member) && member.threadId === id) {
      if (event.id !== undefined) this.recipients.set(event, member)
      for (const listener of member.listeners) {
        try { listener(event) } catch { console.warn('[codex-runtime] event listener failed') }
      }
    } else if (Array.from(group.members).some(m => m.opening)) {
      // Codex can replay requests before the resume response, even in the
      // same WebSocket read. Deliver only once the returned thread matches.
      const queue = group.early.get(id) ?? []
      queue.push(event)
      group.early.set(id, queue)
    }
  }

  async openThread(session: CodexSession, method: 'thread/start' | 'thread/resume' | 'thread/fork',
    params: Record<string, unknown>) {
    const { group, member } = this.current(session)
    const resume = method === 'thread/resume' ? params.threadId : undefined
    if (member.opening || member.threadId || (resume !== undefined &&
        (typeof resume !== 'string' || !resume || this.threads.has(resume)))) throw failure('thread-unavailable')
    member.opening = true
    if (typeof resume === 'string') {
      member.resuming = resume
      this.threads.set(resume, member)
    }
    try {
      const result = await this.call(member, method, params) as { thread?: { id?: string } }
      this.current(member)
      const id = result?.thread?.id
      if (!id || typeof id !== 'string' || (resume !== undefined && resume !== id) ||
          (this.threads.has(id) && this.threads.get(id) !== member)) throw failure('thread-mismatch')
      member.threadId = id
      this.threads.set(id, member)
      const events = group.early.get(id) ?? []
      group.early.delete(id)
      for (const event of events) this.receive(group, event)
      return result
    } finally {
      member.opening = false
      member.resuming = undefined
      if (!member.threadId && typeof resume === 'string' && this.threads.get(resume) === member) this.threads.delete(resume)
      if (!Array.from(group.members).some(m => m.opening)) group.early.clear()
    }
  }

  private async call(member: Member, method: string, params: object, signal?: AbortSignal) {
    const { group } = this.current(member)
    const live = await group.server.ready
    this.current(member)
    const result = await live.request(method, params,
      AbortSignal.any([member.abort.signal, signal ?? AbortSignal.timeout(30_000)]))
    this.current(member)
    return result
  }

  request(session: CodexSession, method: string, params: Record<string, unknown>, signal?: AbortSignal) {
    const { member } = this.current(session)
    if (!member.threadId || (params.threadId !== undefined && params.threadId !== member.threadId)) {
      throw failure('thread-mismatch')
    }
    return this.call(member, method, { ...params, threadId: member.threadId }, signal)
  }

  async respond(session: CodexSession, event: CodexEvent, result: object, pending?: () => boolean) {
    const { group } = this.current(session)
    const live = await group.server.ready
    const { member } = this.current(session)
    if (!member.threadId || eventThread(event) !== member.threadId || this.recipients.get(event) !== member ||
        (pending && !pending())) {
      throw failure('thread-mismatch')
    }
    live.respond(event, result)
  }

  private remove(group: Group, member: Member) {
    group.members.delete(member)
    this.sessions.delete(member.sessionId)
    const id = member.threadId ?? member.resuming
    if (id && this.threads.get(id) === member) this.threads.delete(id)
    member.listeners.clear()
    member.abort.abort()
    if (!this.sessions.size) this.options.onActive?.(false)
  }

  async release(session: CodexSession, reviewed?: { turnId?: string }) {
    if (this.sessions.get(session.sessionId) !== session) return
    const { group, member } = this.current(session)
    this.remove(group, member)
    if (!group.members.size) return this.retire(group, false)
    if (member.threadId) {
      const threadId = member.threadId
      try {
        const live = await group.server.ready
        if (group.retiring) return group.retiring
        // Removing a PTY doesn't stop an active turn on a shared App Server.
        // Only interrupt the exact turn reviewed for this departing member.
        const signal = reviewed && AbortSignal.timeout(3000)
        if (reviewed?.turnId) {
          if (this.threads.has(threadId)) throw failure('thread-resumed')
          await live.request('turn/interrupt', { threadId, turnId: reviewed.turnId }, signal)
        }
        if (!this.threads.has(threadId)) await live.request('thread/unsubscribe', { threadId }, signal)
      } catch {
        // The last selected member may already have stopped this entire group.
        if (group.retiring) return group.retiring
        if (reviewed) throw new Error('Could not confirm shutdown of the selected Codex thread')
        // Other workers still own this connection. Never retry after a resume.
      }
    }
  }

  private retire(group: Group, failed: boolean) {
    this.groups.delete(group.id)
    const members = [...group.members]
    for (const member of members) this.remove(group, member)
    group.early.clear()
    const done = group.retiring = group.server.stop()
    this.closing.add(done)
    void done.then(() => this.closing.delete(done))
    if (failed) for (const member of members) this.options.onDisconnect?.(member)
    return done
  }

  async stop() {
    this.stopped = true
    for (const group of this.groups.values()) this.retire(group, false)
    await Promise.all(this.closing)
  }
}
