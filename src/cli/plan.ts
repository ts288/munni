import { createReadStream } from 'node:fs'
import { linkDev, withLocalDev } from '../runtime/dev-link'
import { dataDirectory } from '../runtime/paths'
import { planByteLimit, planPageSize, reviewedText } from '../shared/plan'
import { parseFlows } from '../shared/plan-flow'
import type { TaskStatus } from '../shared/types'
import { linkedTask } from '../shared/task-link'
import { runGroupGit } from './plan-git'
import { currentLink, currentPane, agentIdentity } from './caller'
import { maxReportBytes } from '../shared/inbox'
import { boolean, parse, parseRevision, readInput, readJsonObject, request, string, UsageError } from './common'

const planUsage = {
  'dev-link': 'dev-link <task-id> --revision <number> [--file <dev.json>] [--json]\n  Read or attach local Dev settings to a completed plan without groups. Does not deploy or change the reviewed plan.',
  git: 'git <task-id> <group-id> prepare|status|merge|integrate|publish|cleanup --revision <number> [--allow-push] [--json]',
  show: 'show <task-id> [--json] [--page <number> --revision <number>]',
  report: 'report (TEXT | --stdin) --key KEY [--json]\n  Save a worker result for automatic delivery to the original main conversation.',
  dispatch: 'dispatch <task-id> <worker-id> --session <session-id> --revision <number> [--json]\n  Deliver the reviewed plan from its author. Managed workers require an idle, verified conversation. Check uncertain delivery before retrying.',
  launch: 'launch <task-id> <worker-id> --revision <number> [--json]\n  Open the assigned worker with the Tree model and effort, or return its existing managed tab.',
  tests: 'tests <task-id> [--json]',
  update: 'update <task-id> (--plan-json JSON | --file <path> | --stdin) [--current] [--reason <text>] [--json]\n  Submit goal, approach, ordered phases, prs and tests. Use groups for review units and dev for the local Compose project. Include the latest revision when editing. Use --file - for stdin.\n  In the implementation string use ## sections, ### changes and #### Implementation Details for collapsible technical paragraphs.\n  For pipeline.asIs and pipeline.toBe use @diagram key | title, id | role | optional detail and links (a -> b | relationship).\n  Use @layout flow for selectable steps, @label id | subtitle for visible details and @decision id for a diamond.\n  Optional @field id | text lines show data on a node or tree item. A TO-BE row may end in | added, | changed or | kept.\n  @group title through @end encloses related nodes. Write links explicitly. Non-flow views also support @tree, @table and @sequence.\n  TO-BE supports @review, id added, id changed and id kept. In a TO-BE flow, mark edges with a -> b | condition | added (or changed, kept). See munni-terminal for notation.',
  confirm: 'confirm <task-id> --revision <number> [--assign [--dependencies <JSON phase ID map>]] [--json]',
  'phase-status': 'phase-status <task-id> <phase-id> --status pending|in_progress|completed|blocked --revision <number> [--json]',
  'commit-status': 'commit-status <task-id> <commit-id> --status pending|in_progress|completed|blocked --revision <number> [--json]',
} as const

export async function planCommand(command: string | undefined, args: string[]) {
  if (!command || command === '--help') {
    console.log('Usage: munni plan <command>\n\n' + Object.values(planUsage).join('\n'))
    return
  }
  if (!Object.hasOwn(planUsage, command)) throw new UsageError('Unknown plan command. See munni plan --help.')
  const help = `Usage: munni plan ${planUsage[command as keyof typeof planUsage]}`
  const progress = command === 'commit-status' || command === 'phase-status'
  const { values, positionals } = parse(args, {
    help: boolean, json: boolean,
    ...(command === 'update' ? { 'plan-json': string, file: string, stdin: boolean, reason: string, current: boolean } : {}),
    ...(progress ? { status: string } : {}),
    ...(command === 'confirm' ? { assign: boolean, dependencies: string } : {}),
    ...(command === 'git' ? { 'allow-push': boolean } : {}),
    ...(command === 'dev-link' ? { file: string, revision: string } : {}),
    ...(command === 'report' ? { key: string, stdin: boolean } : {}),
    ...(command === 'dispatch' ? { session: string } : {}),
    ...(command === 'show' ? { page: string } : {}),
    ...(progress || ['git', 'show', 'confirm', 'launch', 'dispatch'].includes(command) ? { revision: string } : {}),
  })
  if (values.help) return console.log(help)
  if (command === 'report') {
    if (!values.key || typeof values.key !== 'string' || positionals.length !== (values.stdin ? 0 : 1))
      throw new UsageError(help)
    const { sessionId, paneId, taskId } = await currentPane()
    if (!taskId) throw new UsageError('Report from an assigned worker terminal.')
    const text = values.stdin ? await readInput(process.stdin, maxReportBytes) : positionals[0]
    const receipt = await request('plan.report', { sessionId, paneId, taskId, agent: agentIdentity(),
      groupId: process.env.MUNNI_CODEX_GROUP, text, key: values.key })
    return console.log(JSON.stringify(receipt, null, values.json ? undefined : 2))
  }
  if (positionals.length !== (command === 'git' ? 3 : progress || command === 'launch' || command === 'dispatch' ? 2 : 1)) throw new UsageError(help)
  const [taskId, itemId] = positionals
  const print = (value: unknown) => console.log(JSON.stringify(value, null, values.json ? undefined : 2))
  if (command === 'dev-link') {
    const revision = parseRevision(values.revision)
    const plan = await request('plan.show', { taskId })
    if (!plan || plan.revision !== revision) throw new UsageError('Plan changed. Check the current revision.')
    if (typeof values.file !== 'string') return print(withLocalDev(dataDirectory(), plan)?.dev ?? null)
    const raw = JSON.parse(await readInput(createReadStream(values.file)))
    const work = await request('work.show', { taskId })
    return print(await linkDev(dataDirectory(), plan, work, raw))
  }
  if (command === 'git') {
    return print(await runGroupGit(taskId, itemId, positionals[2], parseRevision(values.revision), !!values['allow-push']))
  }
  if (command === 'show') {
    const plan = await request('plan.show', { taskId })
    if (values.page === undefined && values.revision === undefined) return print(plan)
    if (!plan || plan.revision !== parseRevision(values.revision)) throw new UsageError('Plan changed. Check the current revision.')
    if (values.page === undefined) return print(plan)
    const chars = Array.from(reviewedText(plan))
    const page = Number(values.page)
    const pages = Math.ceil(chars.length / planPageSize)
    if (!Number.isSafeInteger(page) || page < 1 || page > pages) throw new UsageError('Invalid plan page')
    const text = chars.slice((page - 1) * planPageSize, page * planPageSize).join('')
    return values.json ? print({ page, pages, text }) : console.log(text)
  }
  if (command === 'dispatch') {
    if (typeof values.session !== 'string' || !values.session) throw new UsageError(help)
    const revision = parseRevision(values.revision)
    return print(await request('plan.dispatch', { taskId, workerId: itemId, sessionId: values.session, revision, link: await currentLink() }))
  }
  if (command === 'launch') {
    const revision = parseRevision(values.revision)
    return print(await request('plan.launch', { taskId, workerId: itemId, revision, link: await currentLink() }))
  }
  if (command === 'tests') return print(await request('plan.tests', { taskId }))

  let result
  if (command === 'update') {
    const plan = await readJsonObject(values, 'plan-json', help, planByteLimit)
    // Check new diagrams even when connected to a compatible older server.
    if ('phases' in plan && Array.isArray(plan.phases)) {
      for (const phase of plan.phases) {
        const pair = phase?.pipeline
        if (typeof pair?.asIs !== 'string' || typeof pair.toBe !== 'string') continue
        try { parseFlows(pair) }
        catch (error) { throw new UsageError(`Phase ${phase.id}: ${(error as Error).message}`) }
      }
    }
    const link = values.current ? await currentLink() : undefined
    if (link && await linkedTask(request, link) !== taskId) throw new UsageError('Link the intended Task to this terminal before publishing its plan.')
    result = await request('plan.update', { taskId, plan, reason: values.reason as string | undefined, link })
    if (link) {
      try {
        if (await linkedTask(request, link) !== taskId) throw new Error('The terminal link changed')
      } catch (error) {
        throw new Error(`Plan revision ${result.revision} was saved. Link unverified. ${(error as Error).message}`)
      }
    }
  } else if (command === 'confirm') {
    const revision = parseRevision(values.revision)
    if (values.dependencies !== undefined && !values.assign) throw new UsageError(help)
    const dependencies = typeof values.dependencies === 'string' ? JSON.parse(values.dependencies) : undefined
    if (values.assign) {
      // Legacy plans still accept an explicit external target. A discussion requires its verified main.
      const link = agentIdentity() ? await currentLink().catch(() => undefined) : undefined
      result = await request('plan.confirmAssigned', { taskId, revision, dependencies, link, groupId: process.env.MUNNI_CODEX_GROUP })
    } else result = await request('plan.confirm', { taskId, revision })
  } else {
    if (!values.status) throw new UsageError(help)
    const change = { taskId, status: values.status as TaskStatus, revision: parseRevision(values.revision) }
    result = command === 'phase-status' ? await request('plan.phaseStatus', { ...change, phaseId: itemId })
      : await request('plan.commitStatus', { ...change, commitId: itemId })
  }
  if (values.json) print(result)
  else console.log(`Plan ${result.id} · ${result.status} · revision ${result.revision}`)
}
