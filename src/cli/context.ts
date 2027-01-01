import { nextAction, noteKinds, type NoteKind } from '../shared/work'
import { boolean, parse, readJsonObject, request, string, UsageError } from './common'
import { evidence, evidenceOptions } from './evidence'
import { activitySessionId, currentLink } from './caller'

const usage = [
  'munni context branch TASK --revision N (--edit-json JSON | --stdin) [--json]  JSON: {node?,currentId?,reason?}. Start at revision 0.',
  'munni context show TASK [--since SEQ] [--before SEQ] [--json]',
  'munni context turn TASK --question TEXT --answer TEXT [--action TEXT] [--planning] [--json]',
  'munni context add TASK --kind ' + noteKinds.join('|') + ' --summary TEXT',
  'For discussion outcomes include --reason TEXT (why and verification) --usage TEXT --remaining TEXT',
  'munni context resolve TASK SEQ --summary TEXT',
  'munni context evidence TASK SEQ [--json]',
  'Add and resolve accept --reason TEXT --next TEXT --original TEXT --git --screenshot FILE --log FILE --json',
].join('\n')

function sequence(raw: unknown) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new UsageError(usage)
  return Number(raw)
}

export async function contextCommand(command: string | undefined, args: string[]) {
  if (!command || command === '--help' || args.includes('--help')) return console.log(usage)
  const write = command === 'add' || command === 'resolve'
  const { positionals, values } = parse(args, {
    json: boolean, ...(command === 'branch' ? { revision: string, 'edit-json': string, stdin: boolean } : {}),
    ...(command === 'show' ? { since: string, before: string } : {}),
    ...(command === 'turn' ? { question: string, answer: string, action: string, planning: boolean } : {}),
    ...(command === 'add' ? { kind: string, usage: string, remaining: string } : {}),
    ...(write ? { summary: string, reason: string, next: string, ...evidenceOptions } : {}),
  })
  const [taskId, seq] = positionals
  if (!taskId || positionals.length !== (command === 'resolve' || command === 'evidence' ? 2 : 1)) throw new UsageError(usage)
  const print = (data: unknown) => console.log(JSON.stringify(data, null, values.json ? undefined : 2))
  if (command === 'branch') {
    const revision = sequence(values.revision)
    const edit = await readJsonObject(values, 'edit-json', usage)
    return print(await request('work.discuss', { taskId, link: await currentLink(),
      groupId: process.env.MUNNI_CODEX_GROUP, revision, edit }))
  }
  if (command === 'show') {
    const work = await request('work.show', { taskId, since: values.since === undefined ? 0 : sequence(values.since),
      before: values.before === undefined ? undefined : sequence(values.before) })
    return print({ ...work, nextAction: nextAction(work) })
  }
  if (command === 'evidence') return print(await request('work.evidence', { taskId, seq: sequence(seq) }))
  if (command === 'turn') {
    if (!values.question || !values.answer) throw new UsageError(usage)
    const link = await currentLink().catch(() => undefined)
    return print(await request('work.add', {
      link,
      taskId, kind: 'turn', planning: values.planning ? true : undefined, question: values.question as string, summary: values.answer as string,
      action: values.action as string | undefined, sessionId: link?.sessionId ?? await activitySessionId(),
    }))
  }
  if (!write || !values.summary || (command === 'add' && !noteKinds.includes(values.kind as NoteKind))) throw new UsageError(usage)
  const outcome = values.kind === 'outcome'
  const link = outcome ? await currentLink() : await currentLink().catch(() => undefined)
  const plan = outcome ? await request('plan.show', { taskId }) : undefined
  const result = await request('work.add', {
    link, planId: plan?.id, planRevision: plan?.history.at(-1)?.revision,
    taskId, kind: command === 'resolve' ? 'resolution' : values.kind as NoteKind,
    usage: values.usage as string | undefined, remaining: values.remaining as string | undefined,
    resolves: command === 'resolve' ? sequence(seq) : undefined,
    summary: values.summary as string, reason: values.reason as string | undefined, next: values.next as string | undefined,
    sessionId: link?.sessionId ?? await activitySessionId(), evidence: evidence(values, process.cwd()),
  })
  print(result)
}
