import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { CodexApp } from '../runtime/codex-app'
import { delimiter, dirname, resolve } from 'node:path'
import { connectSocket, runtimePaths } from '../runtime/paths'
import { readMessages, sendMessage } from '../runtime/socket'
import { checkServer, type CodexInvocation, type Methods, type Response, type ServerInfo } from '../shared/protocol'

type Options = Pick<CodexInvocation, 'mode' | 'cwd' | 'roots' | 'model' | 'effort' | 'approval' | 'sandbox' | 'threadId'>

// The shell launcher already excludes utilities and explicit connection flags.
// Only translate combinations whose meaning is known for the installed TUI.
export function codexOptions(args: string[]) {
  const options: Options = { mode: 'start', cwd: process.cwd(), roots: [] }
  const tui: string[] = []
  const positional: string[] = []
  let last = false
  let all = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') {
      positional.push(...args.slice(i + 1))
      break
    }
    if (!arg.startsWith('-')) {
      if (!positional.length && options.mode === 'start' && (arg === 'resume' || arg === 'fork')) options.mode = arg
      else positional.push(arg)
      continue
    }
    if (arg === '--no-alt-screen') { tui.push(arg); continue }
    if (arg === '--last') { last = true; continue }
    if (arg === '--all') { all = true; continue }
    const equal = arg.indexOf('=')
    const key = equal < 0 ? arg : arg.slice(0, equal)
    const value = equal < 0 ? args[++i] : arg.slice(equal + 1)
    if (!value || value.startsWith('-')) return
    switch (key) {
      case '-C': case '--cd': options.cwd = resolve(value); break
      case '-m': case '--model': options.model = value; break
      case '-s': case '--sandbox':
        if (!['read-only', 'workspace-write', 'danger-full-access'].includes(value)) return
        options.sandbox = value
        break
      case '-a': case '--ask-for-approval':
        if (!['never', 'on-request'].includes(value)) return
        options.approval = value
        break
      case '--add-dir': options.roots.push(resolve(value)); break
      case '-c': case '--config': {
        const effort = /^model_reasoning_effort=(["']?)(none|minimal|low|medium|high|xhigh|ultra)\1$/.exec(value)
        if (!effort) return
        options.effort = effort[2]
        break
      }
      default: return
    }
  }
  if (options.mode === 'start' && (last || all)) return
  const target = options.mode !== 'start' && !last ? positional.shift() : undefined
  if (positional.length > 1) return
  if (target && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(target)) options.threadId = target.toLowerCase()
  return { options, target, last, all, tui, prompt: positional[0] }
}

export function remoteArgs(remote: string, id: string, tui: string[], prompt?: string) {
  return ['--remote', remote, ...tui, 'resume', id, ...(prompt === undefined ? [] : ['--', prompt])]
}

type ThreadChoice = { id: string; name?: string; preview?: string; cwd?: string }

// Resolve a picker, a name or --last without ever acquiring a writer. In
// particular, cancelling an ambiguous name must not open a new conversation.
export async function chooseThread(parsed: NonNullable<ReturnType<typeof codexOptions>>,
    list: (params: object) => Promise<{ data: ThreadChoice[]; nextCursor?: string | null }>,
    choose: (rows: ThreadChoice[]) => Promise<number | undefined>) {
  const { options, last, all, target } = parsed
  let cursor: string | undefined
  const rows: ThreadChoice[] = []
  do {
    const page = await list({
      cursor, limit: last ? 1 : 40, cwd: all || target ? undefined : options.cwd,
      searchTerm: target, sortKey: 'updated_at',
    })
    for (const thread of page.data) {
      if ((!target || thread.name === target) && /^[a-f0-9-]{36}$/i.test(thread.id)) rows.push(thread)
    }
    if (last || (target && rows.length > 1)) break
    if (!target && rows.length) {
      const index = await choose(rows)
      if (index === undefined || index !== rows.length) return index === undefined ? undefined : rows[index]?.id
      rows.length = 0
    }
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  if (!rows.length) throw new Error('No matching Codex conversation.')
  if (rows.length === 1) return rows[0].id
  const index = await choose(rows)
  return index === undefined ? undefined : rows[index]?.id
}

async function select(executable: string, parsed: NonNullable<ReturnType<typeof codexOptions>>) {
  const { PATH: path, CODEX_HOME: home } = process.env
  if (home) process.env.CODEX_HOME = resolve(home)
  process.env.PATH = dirname(executable) + delimiter + path
  let history
  try { history = new CodexApp(dirname(runtimePaths().socket)) }
  finally {
    process.env.PATH = path
    if (home) process.env.CODEX_HOME = home
  }
  try {
    await history.ready
    return await chooseThread(parsed, params => history.request('thread/list', params), async rows => {
      const reader = createInterface({ input: process.stdin, output: process.stdout })
      try {
        for (const [index, thread] of rows.entries()) {
          const title = (thread.name || thread.preview || '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, 100)
          console.log(index + 1, thread.id, title)
        }
        const value = await reader.question('Conversation number, n for next page, or Enter to cancel: ')
        if (value === 'n' && !parsed.target) return rows.length
        if (/^[1-9]\d*$/.test(value) && Number(value) <= rows.length) return Number(value) - 1
      } finally { reader.close() }
    })
  } finally { history.close() }
}

async function run(executable: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(executable, args, { stdio: 'inherit', env })
  // The foreground process group already receives terminal signals. Keep
  // the lease alive on Ctrl+C until the TUI itself has actually exited.
  const interrupt = () => {}
  process.on('SIGINT', interrupt)
  try {
    process.exitCode = await new Promise<number>((resolve, reject) => {
      child.once('error', () => reject(new Error('Could not start the selected Codex executable.')))
      child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)))
    })
  } finally {
    process.off('SIGINT', interrupt)
  }
}

export async function launchCodex(file: string, args: string[]) {
  const executable = resolve(file)
  const { MUNNI_CODEX_LAUNCH: capability, MUNNI_CODEX_PURPOSE: purpose = 'direct', ...env } = process.env
  const { MUNNI_SESSION_ID: sessionId, MUNNI_PANE_ID: paneId } = env
  if (!capability || !sessionId || !paneId || env.TERM_PROGRAM !== 'munni' ||
      (purpose !== 'direct' && purpose !== 'worker' && purpose !== 'restore' && purpose !== 'quick')) {
    throw new Error('Missing Munni terminal launcher.')
  }
  const parsed = codexOptions(args)
  const version = parsed && spawnSync(executable, ['--version'], {
    env, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (!parsed || version?.status !== 0 || version.stdout.trim() !== 'codex-cli 0.180.0') {
    if (purpose === 'worker') throw new Error('Tree workers require the managed Codex App Server launcher.')
    if (process.execve) process.execve(executable, [executable, '--no-daemon', ...args], env as Record<string, string>)
    return run(executable, ['--no-daemon', ...args], env)
  }
  // Resolve relative homes before the picker and server change directories.
  if (env.CODEX_HOME) env.CODEX_HOME = resolve(env.CODEX_HOME)
  const { options, tui, prompt } = parsed
  if (options.mode !== 'start' && !options.threadId) {
    options.threadId = await select(executable, parsed)
    if (!options.threadId) return
  }
  const params: CodexInvocation = {
    ...options, sessionId, paneId, capability, purpose, executable,
    path: env.PATH ?? '', home: env.HOME, codexHome: env.CODEX_HOME,
  }
  // This socket is the lifetime of this invocation, not the login shell.
  // Closing it also cancels a pending open. Never retry an uncertain launch.
  const socket = await connectSocket(runtimePaths().socket)
  try {
    const target = await new Promise<Methods['codex.launch'][1]>((resolve, reject) => {
      const fail = () => reject(new Error('Could not confirm the Codex connection. Check the original terminal.'))
      socket.once('error', fail)
      socket.once('close', fail)
      socket.setTimeout(60000, fail)
      readMessages(socket, message => {
        const response = message as Response
        if (response.id === 0) {
          if (!response.ok) return fail()
          try { checkServer(response.result as ServerInfo) } catch { return fail() }
          sendMessage(socket, { id: 1, method: 'codex.launch', params })
        } else if (response.id === 1) {
          if (!response.ok) return reject(new Error(response.error))
          resolve(response.result as Methods['codex.launch'][1])
        }
      })
      sendMessage(socket, { id: 0, method: 'server.info', params: undefined })
    })
    socket.setTimeout(0)
    await run(executable, remoteArgs(target.remote, target.threadId, tui, prompt), env)
  } finally {
    socket.destroy()
  }
}
