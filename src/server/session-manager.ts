import { randomUUID } from 'node:crypto'
import { terminalName } from '../shared/layout'
import type { RestoreTarget, SavedAgent } from '../runtime/layout-store'
import { spawn as spawnProcess } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, resolve } from 'node:path'
import { spawn, type IPty } from 'node-pty'
import type { AgentIdentity, Attachment, ReplaySize, TerminalSession, WaitKind } from '../shared/types'
import { conversationKey } from '../runtime/conversation-store'
import type { CodexEvent } from '../runtime/codex-live'
import type { CodexInvocation, ServerEvent } from '../shared/protocol'
import { CodexResume, CodexSwitch } from './codex-resume'
import { AgentActivity, screenCue, titleCue } from './agent-activity'
import { ShellActivity } from './shell-activity'
import { Screen, type ProgramStatus } from '../runtime/screen'
import { removeNpmPrefix } from '../runtime/paths'
import { execution, type WorkerExecution } from '../shared/worker-execution'

const historyLimit = 512 * 1024
const historyChunkLimit = 4096
// Ghostty sends SGR, URXVT or legacy mouse reports. A wheel tick can repeat
// up to five reports in one write. None of these edits the agent's draft.
const mouseReports = /^(?:\x1b\[(?:<\d+;\d+;\d+[Mm]|\d+;\d+;\d+M|M[ -\u07ff]{3})){1,5}$/u

export type QuickLaunch = { start?: AgentIdentity['provider']; resume?: SavedAgent }
interface Session {
  externalShell?: boolean
  worker?: boolean
  launcher?: string
  launch?: { purpose: CodexInvocation['purpose']; worker?: WorkerExecution; resume?: string }
  managed?: { active: boolean; suspended: boolean; switching: CodexSwitch }
  firstInput?: boolean
  quickStart?: AgentIdentity['provider']
  quickResume?: SavedAgent
  restoring?: RestoreTarget
  codexResume?: CodexResume
  info: TerminalSession
  agent?: TerminalSession['agent']
  activity?: AgentActivity
  shellActivity: ShellActivity
  draftInput?: boolean
  draftBreaks?: number
  composing?: Set<object>
  agentVersion: number
  inputVersion: number
  interruptedVersion?: number
  implementationSentAt?: number
  pty: IPty
  exited: PromiseWithResolvers<void>
  cleanup?: Promise<void>
  screen: Screen
  sequence: number
  chunks: { data: string; bytes: number; cols: number; rows: number }[]
  bytes: number
}

function loginShell() {
  for (const candidate of [process.env.SHELL, userInfo().shell, '/bin/sh']) {
    if (!candidate || !isAbsolute(candidate)) continue
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // Try the next shell.
    }
  }
  throw new Error('No executable login shell was found')
}

// Only a new PTY may launch a saved conversation. The identity validator
// excludes flags and shell syntax. No text is written into a running shell.
function loginArgs(env: NodeJS.ProcessEnv, resume?: AgentIdentity, worker?: WorkerExecution, start?: AgentIdentity['provider']) {
  const shell = basename(env.SHELL!)
  let login = 'exec "$SHELL" -l'
  if (shell === 'zsh') {
    // Preserve the user's startup directory. For a managed launch install
    // the interactive shell integration only when the foreground CLI exits.
    if (env.ZDOTDIR !== undefined) env.MUNNI_USER_ZDOTDIR = env.ZDOTDIR
    else delete env.MUNNI_USER_ZDOTDIR
    if (start || worker || resume) login = 'export ZDOTDIR="${MUNNI_CLI%/*}/zsh"\n' + login
    else env.ZDOTDIR = resolve(dirname(env.MUNNI_CLI!), 'zsh')
  } else if (shell === 'bash') {
    // Run after the login profile and preserve any inherited prompt command.
    const restore = 'case "$PATH:" in "${MUNNI_CLI%/*}:"*) ;; *) export PATH="${MUNNI_CLI%/*}:$PATH" ;; esac'
    env.PROMPT_COMMAND = [env.PROMPT_COMMAND, restore].filter(Boolean).join('\n')
  }
  const codex = (purpose: string) => env.MUNNI_CODEX_LAUNCH
    ? 'MUNNI_CODEX_PURPOSE=' + purpose + ' "${MUNNI_CLI%/*}/codex"' : 'codex --no-daemon'
  if (start) {
    const command = start === 'codex' ? codex('quick') : 'claude'
    return ['-l', '-i', '-c', command + '\n' + login]
  }
  if (worker) {
    // Only the validated enum values can reach this login shell, never plan text.
    const { model, effort } = execution(worker)
    return ['-l', '-i', '-c', `${codex('worker')} --model ${model} -c 'model_reasoning_effort="${effort}"' || exit $?\n${login}`]
  }
  if (!resume) return ['-l']
  conversationKey(resume)
  const cli = resume.provider === 'codex' ? codex('restore') + ' resume' : 'claude --resume'
  return ['-l', '-i', '-c', cli + " '" + resume.conversationId + "'\n" + login]
}

function shellNodeBin() {
  const executable = basename(process.execPath) === 'node' ? process.execPath : process.env.npm_node_execpath
  if (executable && isAbsolute(executable) && basename(executable) === 'node') return dirname(executable)
}

export function nextNumberedName(items: Iterable<{ name: string }>, prefix = '') {
  const used = new Set<string>()
  for (const item of items) used.add(item.name)
  let number = 1
  while (used.has(prefix + number)) number++
  return prefix + number
}

// node-pty looks up the foreground process group on the PTY, including
// when the user starts or exits an agent in an existing shell.
function foregroundAgent(pty: IPty): TerminalSession['agent'] {
  try {
    const name = basename(pty.process || '')
    if (name === 'codex' || name === 'claude') return name
    // macOS can report the native Claude Code binary's version instead of
    // its symlink name. Match the installed executable, never a version alone.
    if (process.platform === 'darwin' && /^\d+\.\d+\.\d+$/.test(name)) {
      const binary = realpathSync(resolve(homedir(), '.local/bin/claude'))
      if (binary === resolve(homedir(), '.local/share/claude/versions', name)) return 'claude'
    }
  } catch {
    // The PTY can disappear between the process check and onExit.
  }
}

export function usableDirectory(cwd: string) {
  try {
    if (typeof cwd !== 'string' || !isAbsolute(cwd) || !statSync(cwd).isDirectory()) return false
    accessSync(cwd, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>()

  constructor(private readonly emit: (event: ServerEvent) => void,
    private readonly onVerified?: (id: string, target?: RestoreTarget) => void,
    private readonly onInput?: (id: string, submitted: boolean) => void,
    private readonly beforeCleanExit?: (paneId: string) => void,
    private readonly onAgentExit?: (id: string) => void,
    private readonly managedReview?: (id: string, taskId: string, prompt: string) => Promise<void>) {}

  restoring(id: string) {
    return this.sessions.get(id)?.restoring
  }

  firstCodexInput(id: string) {
    const session = this.get(id)
    return session.firstInput && this.foreground(id) === 'codex'
  }

  codexWorking(id: string) {
    const session = this.get(id)
    return this.foreground(id) === 'codex' && session.agent === 'codex' && session.activity?.state === 'running'
  }

  // A second Ctrl+C before the CLI redraws can quit the agent. Only offer one
  // per running state, and leave any input in the terminal composer alone.
  stopVersion(id: string, direct = false) {
    const session = this.get(id)
    if (!session.managed?.suspended && session.activity?.state === 'running' && session.agentVersion !== session.interruptedVersion &&
        (direct && session.managed?.active || !session.draftInput) && !session.composing?.size) return session.agentVersion
  }

  quickStart(id: string) {
    return this.sessions.get(id)?.quickStart
  }

  quickResume(id: string) {
    return this.sessions.get(id)?.quickResume
  }

  finishRestore(id: string) {
    const session = this.get(id)
    session.firstInput = false
    session.launch = undefined
    session.restoring = undefined
    session.codexResume = undefined
    session.quickStart = undefined
    session.quickResume = undefined
  }

  list() {
    return Array.from(this.sessions.values(), ({ info }) => info)
  }

  layoutSessions() {
    return Array.from(this.sessions.values(), ({ info, agent, activity, agentVersion }) =>
      agent ? { ...info, agent, agentState: activity?.state, agentWait: activity?.wait, agentVersion } : info)
  }

  // Keep foreground process names and draft state local to the review check.
  closeState(id: string) {
    const { info, agent, pty, shellActivity, draftInput, composing, inputVersion } = this.get(id)
    if (info.processStatus !== 'running') return
    const shell = agent ? undefined : shellActivity.review
    let foreground: string | undefined
    if (shell) {
      try { foreground = basename(pty.process || '').replace(/^-/, '') || undefined }
      catch { /* The PTY may have exited since the last poll. */ }
    }
    return {
      foreground, inputVersion, commandVersion: shell?.version,
      running: !!shell?.running || (!!foreground && foreground !== basename(info.shell)),
      waiting: !!shell?.waiting, draft: !!(draftInput || shell?.editing), composing: !!composing?.size,
    }
  }

  foreground(id: string) {
    const session = this.sessions.get(id)
    if (session?.info.processStatus !== 'running') return
    return session.managed?.active ? 'codex' : foregroundAgent(session.pty)
  }

  // The capability belongs to the PTY shell. A session/pane ID alone cannot
  // reserve an execution server. Never expose it on TerminalSession or a child.
  reserveCodex(input: CodexInvocation) {
    const session = this.get(input.sessionId)
    const { info, launch } = session
    if (!session.launcher || session.launcher !== input.capability || session.managed ||
        info.processStatus !== 'running' || info.paneId !== input.paneId ||
        input.purpose !== (launch?.purpose ?? 'direct') || !usableDirectory(input.cwd) ||
        !isAbsolute(input.executable) || !input.path || !['start', 'fork', 'resume'].includes(input.mode)) {
      throw new Error('Cannot verify this Munni launcher.')
    }
    if (launch && (realpathSync(info.initialCwd) !== realpathSync(input.cwd) ||
        (launch.resume ? input.mode !== 'resume' || launch.resume !== input.threadId : input.mode !== 'start') ||
        (launch.worker && (input.model !== launch.worker.model || input.effort !== launch.worker.effort)))) {
      throw new Error('Codex invocation does not match the assigned terminal.')
    }
    session.launch = undefined
    const lease = { active: false, suspended: false, switching: new CodexSwitch() }
    session.externalShell = false
    session.managed = lease
    return {
      activate: () => {
        if (session.managed !== lease || info.processStatus !== 'running' || this.sessions.get(info.id) !== session)
          throw new Error('Codex launch was cancelled.')
        lease.active = true
        session.codexResume = undefined
        this.refreshAgents(info.id)
      },
      close: () => {
        if (session.managed !== lease) return
        session.managed = undefined
        if (!this.sessions.has(info.id)) return
        if (lease.active && session.agent === 'codex') this.track(session, undefined)
        this.finishRestore(info.id)
        this.emit({ event: 'layout.changed' })
      },
    }
  }

  registerExternalShell(id: string) {
    const session = this.get(id)
    if (!session.info.taskId && !session.managed && !session.agent) session.externalShell = true
  }

  externalShell(id: string) {
    const session = this.get(id)
    if (session.externalShell && (session.info.taskId || session.managed || this.foreground(id)))
      session.externalShell = false
    return session.externalShell === true
  }

  managedCodex(id: string) {
    return !!this.sessions.get(id)?.managed
  }

  codexSuspended(id: string) {
    return !!this.sessions.get(id)?.managed?.suspended
  }

  suspendCodex(id: string) {
    const session = this.sessions.get(id)
    if (!session?.managed?.active || session.managed.suspended) return
    session.managed.suspended = true
    // This lease can no longer receive events for its previous conversation.
    session.activity = undefined
    session.agentVersion++
    this.onAgentExit?.(id)
    this.emit({ event: 'layout.changed' })
  }

  private track(session: Session, agent: TerminalSession['agent']) {
    if (session.restoring && agent !== session.restoring.agent.provider) {
      session.restoring = undefined
      session.codexResume = undefined
    }
    if (agent !== session.quickStart) session.quickStart = undefined
    if (session.quickResume && agent !== session.quickResume.provider) {
      session.quickResume = undefined
      session.codexResume = undefined
    }
    const previous = session.agent
    if (agent && !session.managed) session.launch = undefined
    if (agent) session.externalShell = false
    session.agent = agent
    session.firstInput = agent === 'codex' && !session.restoring && !session.quickResume && !session.worker &&
      (!session.info.quick || session.quickStart === 'codex')
    session.implementationSentAt = undefined
    session.shellActivity.reset()
    session.draftInput = false
    session.draftBreaks = 0
    session.activity = agent ? new AgentActivity(state => {
      session.implementationSentAt = undefined
      session.agentVersion++
      const { id, paneId, name } = session.info
      this.emit({ event: 'agent.state', sessionId: id, paneId, agent, name, state })
    }, () => this.emit({ event: 'layout.changed' })) : undefined
    if (previous) this.onAgentExit?.(session.info.id)
  }

  codexEvent(id: string, event: CodexEvent) {
    const session = this.sessions.get(id)
    if (!session?.managed?.active || session.managed.suspended || session.agent !== 'codex') return
    return session.activity?.live(event)
  }

  agentSignal(id: string, signal: Parameters<AgentActivity['signal']>[0], kind?: WaitKind) {
    const session = this.sessions.get(id)
    if (!session) return
    const agent = this.foreground(id)
    if (!agent) return
    if (agent !== session.agent) this.track(session, agent)
    // A permission hook can precede the actual dialog or arrive after an
    // automatic decision. Don't notify while the live CLI still shows work.
    // A visible prompt on the following frame will raise the alert normally.
    if (signal === 'permission' && !session.activity?.reporting) {
      const cue = titleCue(agent, session.screen.title()) ??
        (session.info.cols * session.info.rows <= 50000 ? screenCue(session.screen.frame()) : undefined)
      if (cue === 'running') return
    }
    if (signal === 'interrupt' && !session.activity?.reporting) session.implementationSentAt = undefined
    session.activity?.signal(signal, kind)
  }

  seen(id: string, version: number) {
    const session = this.sessions.get(id)
    if (session && session.agentVersion === version) session.activity?.signal('seen')
  }

  refreshAgents(onlyId?: string) {
    let changed = false
    for (const session of this.sessions.values()) {
      if (onlyId && session.info.id !== onlyId) continue
      const agent = this.foreground(session.info.id)
      // A failed CLI launch may fall back to the login shell before the
      // first poll. Don't reserve that shell for a future unrelated CLI.
      if (!session.managed && (session.restoring || session.quickResume || session.quickStart) && !agent && Date.now() - session.info.createdAt > 15_000 && !session.agent) {
        this.finishRestore(session.info.id)
        this.emit({ event: 'layout.changed' })
        changed = true
      }
      if (session.agent !== agent) {
        const pending = session.restoring
        this.track(session, agent)
        if (pending && !session.restoring) this.emit({ event: 'layout.changed' })
        changed = true
      }
      if (session.info.processStatus === 'running' && session.info.cols * session.info.rows <= 50000) {
        try {
          let frame: ReturnType<Screen['frame']> | undefined
          const current = () => frame ??= session.screen.frame()
          if (!agent || !session.activity) {
            session.shellActivity.observe(session.sequence, current)
            continue
          }
          if (!session.managed && !session.activity.reporting) {
            session.activity.observe(session.sequence, current, titleCue(agent, session.screen.title()))
          }
          const { codexResume, restoring, info } = session
          if (agent === 'codex' && codexResume && (restoring || session.quickResume)) {
            codexResume.observe(session.sequence, current, info.pid,
              () => { if (this.foreground(info.id) === 'codex') session.pty.write('r') },
              () => {
                if (session.codexResume === codexResume && this.foreground(info.id) === 'codex') {
                  this.onVerified?.(info.id, restoring)
                }
              })
          }
        } catch (error) { console.error('Could not inspect agent status', error) }
      }
    }
    return changed
  }

  create(
    { sessionId: id, paneId, tabId, taskId }: { sessionId: string; paneId: string; tabId: string; taskId: string | null },
    onCleanExit: () => void, cwd = homedir(), name = '1', restoring?: RestoreTarget, worker?: WorkerExecution, quick?: QuickLaunch,
  ): TerminalSession {
    if (!usableDirectory(cwd)) {
      throw new Error(`Select an existing, accessible working directory: ${cwd}`)
    }
    const label = terminalName(name)
    const shell = loginShell()
    const cols = 80
    const rows = 24
    const env: NodeJS.ProcessEnv = {
      ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'munni', SHELL: shell,
      MUNNI_SESSION_ID: id, MUNNI_PANE_ID: paneId, MUNNI_TAB_ID: tabId, MUNNI_TASK_ID: taskId ?? '',
    }
    const bin = resolve(__dirname, '../../../bin')
    env.PATH = [bin, shellNodeBin(), env.PATH].filter(Boolean).join(delimiter)
    env.MUNNI_CLI = resolve(bin, 'munni')
    delete env.MUNNI_CODEX_PURPOSE
    delete env.MUNNI_CODEX_GROUP
    // The desktop opts new servers in. Standalone embedders can still use
    // the local CLI, and the launcher checks the selected binary's version.
    if (worker || env.MUNNI_CODEX_MANAGED === '1') env.MUNNI_CODEX_LAUNCH = randomUUID()
    else delete env.MUNNI_CODEX_LAUNCH
    // Launchers such as Codex disable color for their own output. Each new
    // interactive PTY should start in truecolor and honor its shell's settings.
    if (quick) env.MUNNI_QUICK_SESSION = '1'
    else delete env.MUNNI_QUICK_SESSION
    delete env.NO_COLOR
    // A server can outlive the agent or pane that started it. A new terminal
    // must not claim the launcher's conversation when resolving its caller.
    delete env.CODEX_THREAD_ID
    delete env.CLAUDE_CODE_SESSION_ID
    for (const key of ['HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID', 'HERDR_SOCKET_PATH', 'HERDR_BIN_PATH', 'TERM_PROGRAM_VERSION']) {
      delete env[key]
    }
    delete env.ELECTRON_RUN_AS_NODE
    removeNpmPrefix(env)
    const screen = new Screen(true)
    let pty: IPty
    try {
      pty = spawn(shell, loginArgs(env, restoring?.agent ?? quick?.resume, worker, quick?.start), { name: 'xterm-256color', cwd, cols, rows, env })
    } catch (error) {
      screen.dispose()
      throw error
    }
    const info: TerminalSession = {
      id, paneId, name: label, initialCwd: cwd,
      taskId: taskId ?? undefined, shell,
      ...(quick && { quick: true }), pid: pty.pid, cols, rows, createdAt: Date.now(), processStatus: 'running', exitCode: null,
    }
    const shellActivity = new ShellActivity(state => {
      // An agent can take over the PTY before the next process poll.
      if (!foregroundAgent(pty)) this.emit({ event: 'shell.state', sessionId: id, paneId, name: info.name, state })
    })
    const session: Session = { info, pty, screen, shellActivity, agentVersion: 0, inputVersion: 0, sequence: 0, chunks: [], bytes: 0,
      exited: Promise.withResolvers<void>() }
    session.launcher = env.MUNNI_CODEX_LAUNCH
    const resume = restoring?.agent ?? quick?.resume
    if (worker) session.launch = { purpose: 'worker', worker }
    else if (quick?.start === 'codex') session.launch = { purpose: 'quick' }
    else if (resume?.provider === 'codex') session.launch = { purpose: 'restore', resume: resume.conversationId }
    session.worker = !!worker
    session.quickStart = quick?.start
    session.quickResume = quick?.resume
    if (quick?.resume?.provider === 'codex') session.codexResume = new CodexResume(quick.resume.conversationId)
    if (restoring) {
      session.restoring = restoring
      if (restoring.agent.provider === 'codex') session.codexResume = new CodexResume(restoring.agent.conversationId)
    }
    this.sessions.set(id, session)
    const onStatus = (status: ProgramStatus, app: string, kind?: WaitKind) => {
      // The first report can arrive before the first foreground poll. Never
      // let arbitrary terminal output establish an agent's identity.
      const agent = this.foreground(id)
      const provider = app === 'claude-code' ? 'claude' : app
      if (!agent || (provider && provider !== agent)) return
      if (agent !== session.agent) {
        if (status === 'clear') return
        this.track(session, agent)
        this.emit({ event: 'layout.changed' })
      }
      if (!session.managed) session.activity?.report(status, kind)
    }
    pty.onData(data => {
      if (!data || info.processStatus !== 'running' || !this.sessions.has(id)) return
      // Queries can arrive before the GUI opens the pane, or with no GUI at all.
      try {
        const reply = screen.write(data, onStatus)
        if (reply) pty.write(reply)
      } catch (error) {
        console.error('Terminal query failed', id, error)
      }
      const bytes = Buffer.byteLength(data)
      session.chunks.push({ data, bytes, cols: info.cols, rows: info.rows })
      session.bytes += bytes
      while (session.bytes > historyLimit || session.chunks.length > historyChunkLimit) {
        session.bytes -= session.chunks.shift()!.bytes
      }
      this.emit({ event: 'session.output', sessionId: id, sequence: ++session.sequence, data })
      if (!session.agent) session.shellActivity.output(data)
    })
    pty.onExit(({ exitCode, signal }) => {
      if (!signal && exitCode === 0 && this.sessions.has(id)) this.beforeCleanExit?.(info.paneId)
      screen.dispose()
      info.processStatus = 'exited'
      session.exited.resolve(session.cleanup)
      this.track(session, undefined)
      info.exitCode = signal ? null : exitCode
      if (!this.sessions.has(id)) return
      if (info.exitCode === 0) return onCleanExit()
      this.emit({ event: 'session.exited', sessionId: id })
    })
    return info
  }

  info(id: string) {
    return this.get(id).info
  }

  private get(id: string) {
    const session = this.sessions.get(id)
    if (!session) throw new Error('Terminal session no longer exists')
    return session
  }

  assignTask(id: string, taskId: string | undefined, expectedTask?: string) {
    const session = this.get(id)
    const { info } = session
    if (expectedTask !== undefined && info.taskId !== expectedTask) {
      throw new Error('Session is not attached to this Task')
    }
    // Assigning a Task doesn't submit the first prompt of a fresh CLI.
    if (session.restoring || session.quickResume) this.finishRestore(id)
    if (taskId) session.externalShell = false
    info.taskId = taskId
  }

  rename(id: string, name: string) {
    const { info } = this.get(id)
    info.name = terminalName(name)
    this.emit({ event: 'session.renamed', sessionId: id })
  }

  read(id: string) {
    return this.get(id).chunks.map(chunk => chunk.data).join('')
  }

  attach(id: string): Attachment {
    const { info, sequence, chunks, screen } = this.get(id)
    // The bounded log may have dropped the initial full-screen draw, cursor
    // moves and keyboard modes. Seed the new view from the live VT instead.
    if (sequence > chunks.length && info.processStatus === 'running') {
      try {
        const history = screen.snapshot()
        if (history) return { sequence, history, cols: info.cols, rows: info.rows }
      } catch (error) {
        console.error('Could not snapshot the current terminal screen', id, error)
      }
    }
    const historySizes: ReplaySize[] = []
    let offset = 0
    const history = chunks.map(({ data, cols, rows }) => {
      const previous = historySizes.at(-1)
      if (previous?.cols !== cols || previous.rows !== rows) {
        historySizes.push({ offset, cols, rows })
      }
      offset += data.length
      return data
    }).join('')
    return { sequence, history, historySizes, cols: info.cols, rows: info.rows }
  }

  quickState(id: string, provider: AgentIdentity['provider'], direct = false) {
    const session = this.get(id)
    const { info, screen, activity } = session
    if (session.managed?.suspended || (!info.quick && provider !== 'codex') || this.foreground(id) !== provider || session.agent !== provider || !activity ||
        session.restoring || session.quickResume || info.cols * info.rows > 50000) return 'unavailable'
    // Direct App Server requests never paste into the terminal's current line.
    const busy = session.composing?.size || (session.draftInput && !(direct && session.managed?.active))
    if (session.managed && activity.reporting) {
      if (busy) return 'unavailable'
      return activity.state === 'idle' ? 'ready' : activity.state
    }
    const frame = screen.frame()
    const cue = titleCue(provider, screen.title()) ?? screenCue(frame, 'composer')
    if (activity.state === 'waiting' || cue === 'waiting') return 'waiting'
    if (activity.state === 'running' || cue === 'running') return 'running'
    if (busy) return 'unavailable'
    if (cue !== 'ready') return Date.now() - info.createdAt < 15000 ? 'starting' : 'unavailable'
    return activity.state === 'idle' ? 'ready' : activity.state
  }

  // Snapshot the edit version, never the terminal text. A late receipt must
  // not affect a newer draft, another Codex instance or a shell.
  terminalDraft(id: string) {
    const session = this.get(id)
    const { managed, inputVersion } = session
    if (!managed?.active || managed.suspended || !session.draftInput || session.composing?.size) return
    return () => {
      if (this.sessions.get(id) !== session || session.managed !== managed || managed.suspended ||
          this.foreground(id) !== 'codex' || session.inputVersion !== inputVersion ||
          !session.draftInput || session.composing?.size || session.activity?.state === 'waiting') return
      const frame = session.screen.frame()
      if (!frame.cursor || screenCue(frame, 'composer') === 'waiting') return
      const prompt = frame.lines.slice(0, frame.y + 1).findLastIndex(row =>
        /^\s*[›❯](?:\s|$)/u.test(row.map(run => run.text).join('')))
      if (prompt < 0) return
      // Ctrl+U/K erase either side of the cursor. Each additional logical
      // line needs a newline deletion and a text deletion. Never send Enter
      // or Ctrl+C, even if the terminal has already cleared its own draft.
      const breaks = Math.max(session.draftBreaks ?? 0, frame.y - prompt)
      session.pty.write('\x15\x0b'.repeat(1 + 2 * breaks))
      managed.switching = new CodexSwitch()
      session.inputVersion++
      session.draftInput = false
      session.draftBreaks = 0
    }
  }

  sendReview(id: string, taskId: string, prompt: string, implementation = false) {
    const session = this.get(id)
    const agent = this.foreground(id)
    if (session.managed?.suspended) throw new Error('Reopen the selected Codex conversation to verify this terminal.')
    if (session.info.taskId !== taskId || !agent || session.agent !== agent) {
      throw new Error('Select a live main Codex or Claude terminal for this workspace.')
    }
    const state = session.activity?.state
    if (state !== 'idle' && state !== 'done' && state !== 'error') throw new Error('Wait for the main agent to finish or answer its prompt first.')
    // Cover the interval before the first report, hook or screen update. A CLI
    // without hooks must still be able to retry after a lost request.
    if (implementation && session.implementationSentAt !== undefined && Date.now() - session.implementationSentAt < 3000) {
      throw new Error('Implementation request already sent. Wait for the main agent to respond.')
    }
    if (session.draftInput || session.composing?.size) throw new Error('Finish the current input in the main terminal first.')
    if (session.managed) {
      if (!this.managedReview || implementation ||
          !['ready', 'done', 'error'].includes(this.quickState(id, 'codex')))
        throw new Error('Verify the managed conversation before sending.')
      return this.managedReview(id, taskId, prompt)
    }
    this.write(id, '\x1b[200~' + prompt + '\x1b[201~\r')
    if (implementation) session.implementationSentAt = Date.now()
  }

  // IME pre-edit text lives in the renderer until it is committed. Track
  // only the composing clients, never the contents of their drafts.
  composition(id: string, client: object, active: boolean) {
    const session = this.sessions.get(id)
    if (!session) return
    if (active) (session.composing ??= new Set()).add(client)
    else session.composing?.delete(client)
  }

  write(id: string, data: string) {
    const session = this.get(id)
    if (typeof data !== 'string') throw new Error('Expected terminal input as text')
    if (session.info.processStatus !== 'running') throw new Error('Terminal process has exited')
    if (mouseReports.test(data)) {
      session.pty.write(data)
      return
    }
    const typed = !!data && !/^\x1b\[[IO]$/.test(data)
    // Capture a first draft even if the foreground poll hasn't run yet.
    if (typed && !session.agent) {
      const agent = this.foreground(id)
      if (agent) this.track(session, agent)
    }
    // Startup trust dialogs and in-turn approval replies also use Enter.
    // They cannot consume the first composer submission or acknowledge a send.
    const entered = typed && session.agent === 'codex' && data.endsWith('\r')
    const cue = entered && session.info.cols * session.info.rows <= 50000 ? screenCue(session.screen.frame()) : undefined
    const queued = data === '\t' && session.managed?.active && session.activity?.state === 'running' && session.draftInput
    const submitted = (entered || !!queued) && session.activity?.state !== 'waiting' && cue !== 'waiting' &&
      (session.managed?.active || !session.firstInput || (cue === 'ready' && (!!session.draftInput || data.length > 1)))
    if (typed && session.managed?.active && !session.managed.suspended &&
        session.managed.switching.input(data, () => session.screen.frame())) this.suspendCodex(id)
    const retry = typed && session.codexResume?.userInput(data, session.sequence)
    session.pty.write(data)
    if (session.agent) {
      if (data === '\x03') session.interruptedVersion = session.agentVersion
      if (data.endsWith('\r') || data === '\x03' || data === '\x15') {
        session.draftInput = false
        session.draftBreaks = 0
      } else if (typed && !retry) {
        session.draftInput = true
        if (session.managed) session.draftBreaks = Math.min(512,
          (session.draftBreaks ?? 0) + (data.match(/\r\n?|\n/g)?.length ?? 0))
      }
    }
    if (!session.activity) session.shellActivity.input(data)
    else if (!session.managed) session.activity.input(data)
    if (typed) {
      session.inputVersion++
      if (submitted) session.firstInput = false
      this.onInput?.(id, submitted)
    }
  }

  resize(id: string, cols: number, rows: number, width: number, height: number) {
    const { pty, info, screen } = this.get(id)
    if (![cols, rows, width, height].every(Number.isInteger) || cols < 2 || rows < 1 || cols > 4096 || rows > 4096 ||
        cols * rows > 1000000 || width < 1 || height < 1 || width > 512 || height > 512) {
      throw new Error('Invalid terminal dimensions')
    }
    if (info.processStatus === 'exited') return
    if (cols !== info.cols || rows !== info.rows) pty.resize(cols, rows)
    const reply = screen.resize(cols, rows, width, height)
    if (reply) pty.write(reply)
    Object.assign(info, { cols, rows })
  }

  // Capture before removal. A removed session is no longer in the live map,
  // but the PTY may still be exiting and its job cleanup helper is asynchronous.
  exitConfirmation(id: string) {
    return this.get(id).exited.promise
  }

  private terminate({ info, pty }: Session) {
    if (info.processStatus !== 'running') return
    const fallback = () => {
      if (info.processStatus === 'running') pty.kill('SIGKILL')
    }
    // UnixTerminal exposes the PTY master fd outside the portable IPty interface.
    const master = 'fd' in pty && typeof pty.fd === 'number' ? pty.fd : 'ignore'
    try {
      const helper = spawnProcess(resolve(__dirname, 'terminate-pty'), [String(info.pid)], {
        stdio: [master, 'ignore', 'inherit'],
      })
      helper.once('error', error => console.error('Could not start PTY cleanup:', error))
      return new Promise<void>(resolve => helper.once('close', () => {
        fallback()
        resolve()
      }))
    } catch (error) {
      console.error('Could not start PTY cleanup:', error)
      fallback()
    }
  }

  kill(id: string) {
    const session = this.get(id)
    session.cleanup = this.terminate(session)
    this.sessions.delete(id)
    session.screen.dispose()
    this.emit({ event: 'session.removed', sessionId: id })
  }

  stop() {
    for (const session of this.sessions.values()) this.terminate(session)
  }
}
