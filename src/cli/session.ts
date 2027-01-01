import { readFileSync } from 'node:fs'
import { runtimePaths } from '../runtime/paths'
import { stripVTControlCharacters } from 'node:util'
import { agentIdentity, currentPane } from './caller'
import { boolean, maxInput, parse, pathOption, readInput, request, string, UsageError } from './common'

const usage = {
  list: 'list [--json]',
  inspect: 'inspect [--json]  Review sessions in this conversation’s workspace.',
  close: 'close --review <review-id> <session-id> ... [--json]',
  create: 'create [--name <name>] [--cwd <directory>] [--task <task-id>] [--json]',
  rename: 'rename <session-id> <name>',
  send: 'send <session-id> [--paste] [--enter] <text> | send <session-id> --stdin [--paste] [--enter]\n  Use --paste for bracketed paste and --enter to submit in one write.',
  key: 'key <session-id> <enter|escape|ctrl+c|tab|up|down|left|right>',
  read: 'read <session-id> [--lines <1–1000>] [--raw]\n  Defaults to 100 lines and returns at most 64 KiB of buffered output.',
  kill: 'kill <session-id>\n  Terminates and removes the session, including its buffered output.',
} as const

const keys = new Map([
  ['enter', '\r'], ['escape', '\x1b'], ['ctrl+c', '\x03'], ['tab', '\t'],
  ['up', '\x1b[A'], ['down', '\x1b[B'], ['right', '\x1b[C'], ['left', '\x1b[D'],
])

function recentOutput(history: string, lines: number, raw: boolean) {
  const output = raw ? history : stripVTControlCharacters(history)
    .replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
  const records = output.split(/(?<=\n)/)
  if (records.at(-1) === '') records.pop()
  const bytes = Buffer.from(records.slice(-lines).join(''))
  let start = Math.max(0, bytes.length - 64 * 1024)
  while ((bytes[start] & 0xc0) === 0x80) start++
  return bytes.toString('utf8', start)
}

// A standalone CLI has no pane identity. Its separate credential works only
// for unassigned shells started through this CLI on the current server.
function externalShell() {
  const env = process.env
  if (env.MUNNI_SESSION_ID || env.MUNNI_PANE_ID || env.MUNNI_CODEX_GROUP ||
      env.CODEX_THREAD_ID || env.CLAUDE_CODE_SESSION_ID) return {}
  try {
    const shellKey = JSON.parse(readFileSync(runtimePaths().socket + '.shell', 'utf8'))
    if (typeof shellKey === 'string') return { shellKey }
  } catch { /* Older servers do not publish a shell credential. */ }
  return {}
}

// Resolve the same live conversation for reads, input and termination.
// Keep fromSessionId for older servers' child-to-parent input guard.
async function source() {
  const agent = agentIdentity()
  const { MUNNI_SESSION_ID, MUNNI_PANE_ID, MUNNI_CODEX_GROUP: groupId,
    CODEX_THREAD_ID, CLAUDE_CODE_SESSION_ID } = process.env
  if (!agent && (groupId || CODEX_THREAD_ID || CLAUDE_CODE_SESSION_ID))
    throw new UsageError('Cannot identify the calling agent.')
  if (!agent && !MUNNI_SESSION_ID && !MUNNI_PANE_ID) return externalShell()
  const { sessionId, paneId, taskId } = await currentPane()
  return { fromSessionId: sessionId, source: { sessionId, paneId, taskId, agent, groupId } }
}

export async function sessionCommand(command: string | undefined, rest: string[]) {
  if (!command || command === '--help') {
    console.log('Usage: munni session <command>\n\n' + Object.values(usage).join('\n'))
    return
  }
  if (!Object.hasOwn(usage, command)) {
    throw new UsageError('Unknown command. See munni --help.')
  }
  const help = usage[command as keyof typeof usage]
  const options = {
    help: boolean,
    ...(['list', 'create', 'inspect', 'close'].includes(command) ? { json: boolean } : {}),
    ...(command === 'close' ? { review: string } : {}),
    ...(command === 'create' ? { name: string, cwd: string, task: string } : {}),
    ...(command === 'send' ? { stdin: boolean, paste: boolean, enter: boolean } : {}),
    ...(command === 'read' ? { lines: string, raw: boolean } : {}),
  } as const
  const { values, positionals } = parse(rest, options)
  if (values.help) {
    console.log(`Usage: munni session ${help}`)
    return
  }

  if (command === 'inspect' || command === 'close') {
    if (command === 'inspect' ? positionals.length : !values.review || !positionals.length)
      throw new UsageError(`Usage: munni session ${help}`)
    const caller = await source()
    if (!('source' in caller) || !caller.source?.agent) throw new UsageError('Use a verified Munni conversation.')
    if (command === 'inspect') {
      const result = await request('session.inspect', { source: caller.source })
      if (values.json) return console.log(JSON.stringify(result))
      console.log(result.workspace, '· 보호', result.caller, '· review', result.review)
      console.log(result.impact)
      result.candidates.forEach((s, i) => console.log(i + 1, s.page, s.split ? '분할 ' + s.pane : '',
        s.sessionId, s.name, s.task ?? s.cwd, s.role, s.status ?? '', s.agentState ?? s.processStatus,
        s.warnings.length ? '⚠ ' + s.warnings.join(' · ') : ''))
      return
    }
    const result = await request('session.close', {
      source: caller.source, review: values.review as string, sessionIds: positionals,
    })
    console.log(JSON.stringify(result, null, values.json ? undefined : 2))
    if (result.failed.length) process.exitCode = 1
    return
  }

  const expected = command === 'list' || command === 'create' ? 0
    : command === 'rename' || command === 'key' || (command === 'send' && !values.stdin) ? 2 : 1
  if (positionals.length !== expected) throw new UsageError(`Usage: munni session ${help}`)
  const [sessionId, argument] = positionals
  switch (command) {
    case 'list': {
      const list = await request('session.list', undefined)
      if (values.json) console.log(JSON.stringify(list))
      else {
        console.log('ID\tNAME\tINITIAL DIRECTORY\tSTATUS')
        for (const session of list) console.log(
          [session.id, session.name, session.initialCwd, session.processStatus].join('\t'),
        )
      }
      break
    }
    case 'create': {
      const taskId = values.task as string | undefined
      const session = await request('session.create', {
        cwd: pathOption(values.cwd) ?? (taskId === undefined ? process.cwd() : undefined), taskId,
        name: values.name as string | undefined, openInGui: true, ...(!taskId && externalShell()),
      })
      console.log(values.json ? JSON.stringify(session) : session.id)
      break
    }
    case 'rename':
      await request('session.rename', { sessionId, name: argument, ...await source() })
      break
    case 'send': {
      const input = values.stdin ? await readInput() : argument
      if (Buffer.byteLength(input) > maxInput) throw new UsageError('Input exceeds 512 KiB')
      const data = values.paste ? `\x1b[200~${input}\x1b[201~` : input
      await request('session.write', { sessionId, data: values.enter ? data + '\r' : data, ...await source() })
      break
    }
    case 'key': {
      const data = keys.get(argument.toLowerCase())
      if (!data) throw new UsageError(`Unsupported key: ${argument}`)
      await request('session.write', { sessionId, data, ...await source() })
      break
    }
    case 'read': {
      const count = (values.lines as string | undefined) ?? '100'
      const lines = Number(count)
      if (!/^\d+$/.test(count) || lines < 1 || lines > 1000) throw new UsageError('--lines must be between 1 and 1000')
      const history = await request('session.read', { sessionId, ...await source() })
      process.stdout.write(recentOutput(history, lines, values.raw === true))
      break
    }
    case 'kill':
      await request('session.kill', { sessionId, ...await source() })
      break
  }
}
