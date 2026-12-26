import { defaultWaitSeconds, maxReportBytes, maxWaitSeconds } from '../shared/inbox'
import { agentIdentity, currentPane } from './caller'
import { boolean, parse, readInput, request, string, UsageError } from './common'

const usage = [
  'munni inbox send (TEXT | --stdin) [--key KEY] [--json]   Report to the parent of your current Task.',
  'munni inbox read [--unread] [--after ID] [--json]        Read in order, up to 50 reports per page.',
  'munni inbox wait [--timeout SECONDS] [--json]            Return unread reports or wait for one (default 120s).',
  'munni inbox ack ID... [--json]                           Acknowledge only the reports you processed.',
].join('\n')

function number(value: unknown) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new UsageError(usage)
  }
  return Number(value)
}

export async function inboxCommand(command: string | undefined, args: string[]) {
  if (!command || command === '--help' || args.includes('--help')) return console.log(usage)
  const { values, positionals } = parse(args, {
    json: boolean,
    ...(command === 'send' ? { stdin: boolean, key: string } : {}),
    ...(command === 'read' ? { unread: boolean, after: string } : {}),
    ...(command === 'wait' ? { timeout: string } : {}),
  })
  const print = (value: unknown) => console.log(JSON.stringify(value, null, values.json ? undefined : 2))
  if (!['send', 'read', 'wait', 'ack'].includes(command) || (command === 'ack'
    ? !positionals.length || positionals.length > 50
    : positionals.length !== (command === 'send' && !values.stdin ? 1 : 0))) throw new UsageError(usage)
  const { sessionId, paneId, taskId } = await currentPane()
  if (!taskId) throw new UsageError('Link this terminal to a Task before using its inbox.')
  const caller = { sessionId, paneId, taskId, agent: agentIdentity() }
  if (command === 'send') {
    const text = values.stdin ? await readInput(process.stdin, maxReportBytes) : positionals[0]
    return print(await request('inbox.send', { ...caller, text, key: values.key as string | undefined }))
  }
  if (command === 'ack') return print(await request('inbox.ack', { ...caller, ids: positionals.map(number) }))
  if (command === 'wait') {
    const timeout = values.timeout === undefined ? defaultWaitSeconds : number(values.timeout)
    if (timeout > maxWaitSeconds) throw new UsageError('Timeout must be between 1 and 3600 seconds')
    return print(await request('inbox.wait', { ...caller, timeout }))
  }
  const after = values.after === undefined ? undefined : number(values.after)
  print(await request('inbox.read', { ...caller, unread: values.unread === true, after }))
}
