import { splitDirections, type CurrentPane, type PaneInfo, type SplitDirection } from '../shared/types'
import { boolean, parse, pathOption, request, string, UsageError } from './common'
import { sessionStart } from './resume'
import { agentIdentity, currentPane } from './caller'

const paneUsage = {
  list: 'list [--json] [--tab ID]',
  current: 'current [--json]',
  pair: 'pair --json',
  recover: 'recover SESSION_ID [--json]',
  hook: 'hook codex|claude (agent hook JSON on stdin)',
  split: 'split (--current | --pane ID) --direction right|left|up|down [--name NAME] [--task ID] [--cwd DIR] [--json]',
  focus: 'focus ID',
  close: 'close ID',
} as const

const tabUsage = {
  list: 'list [--json] [--task ID]',
  create: 'create [--name NAME] [--task ID] [--cwd DIR] [--json]',
  rename: 'rename ID NAME',
  focus: 'focus ID',
  close: 'close ID',
} as const

function paneRow(pane: PaneInfo | CurrentPane) {
  return [pane.paneId, pane.tabId ?? '-', pane.sessionId, pane.taskId ?? '-', pane.name].join('\t')
}

function printPanes(panes: PaneInfo | CurrentPane | PaneInfo[], json: unknown) {
  if (json) console.log(JSON.stringify(panes))
  else {
    console.log('PANE ID\tWORKSPACE ID\tSESSION ID\tTASK ID\tNAME')
    for (const pane of Array.isArray(panes) ? panes : [panes]) console.log(paneRow(pane))
  }
}

function printFocus(requested: boolean) {
  console.log(requested ? 'Focus requested in the GUI.' : 'No GUI view is connected. No focus request was delivered.')
}

export async function layoutCommand(group: 'pane' | 'tab', command: string | undefined, args: string[]) {
  const commands = group === 'pane' ? paneUsage : tabUsage
  if (!command || command === '--help') {
    if (group === 'tab') console.log('Manage workspaces. The JSON field tabId identifies a workspace.\n')
    console.log(`Usage: munni ${group} <command>\n\n` + Object.values(commands).join('\n'))
    return
  }
  if (!Object.hasOwn(commands, command)) throw new UsageError(`Unknown ${group} command. See munni ${group} --help.`)
  const help = `Usage: munni ${group} ${(commands as Record<string, string>)[command]}`
  const { values, positionals } = parse(args, {
    help: boolean,
    ...(['list', 'current', 'pair', 'recover', 'create', 'split'].includes(command) ? { json: boolean } : {}),
    ...(group === 'pane' && command === 'list' ? { tab: string } : {}),
    ...(group === 'tab' && (command === 'list' || command === 'create') ? { task: string } : {}),
    ...(command === 'create' || command === 'split' ? { name: string, cwd: string } : {}),
    ...(command === 'split' ? { current: boolean, pane: string, direction: string, task: string } : {}),
  })
  if (values.help) {
    console.log(help)
    return
  }
  const expected = command === 'rename' ? 2 : ['focus', 'close', 'hook', 'recover'].includes(command) ? 1 : 0
  if (positionals.length !== expected) throw new UsageError(help)
  const [id, name] = positionals
  switch (command) {
    case 'list':
      if (group === 'pane') printPanes(await request('pane.list', { tabId: values.tab as string | undefined }), values.json)
      else {
        const tabs = await request('tab.list', { taskId: values.task as string | undefined })
        if (values.json) console.log(JSON.stringify(tabs))
        else {
          console.log('WORKSPACE ID\tNAME\tTASK ID\tPANE IDS')
          for (const tab of tabs) console.log([tab.tabId, tab.name, tab.taskId ?? '-', tab.panes.map(pane => pane.paneId).join(', ')].join('\t'))
        }
      }
      return
    case 'hook': {
      if (id !== 'codex' && id !== 'claude') throw new UsageError(help)
      try {
        const reply = await sessionStart(id, process.stdin)
        if (reply) console.log(JSON.stringify(reply))
      } catch (error) {
        // A local integration failure must not prevent the agent from opening.
        console.log(JSON.stringify({ systemMessage: 'Munni could not link this conversation. ' + (error as Error).message }))
      }
      return
    }
    case 'recover': {
      const { recoverPane } = await import('./recover.js')
      printPanes(await recoverPane(id), values.json)
      return
    }
    case 'pair': {
      const agent = agentIdentity()
      if (!agent) throw new UsageError('No unique conversation ID available. Use Link existing task in Munni.')
      const result = await request('agent.pair', { ...agent, cwd: process.cwd() })
      console.log(JSON.stringify(result))
      return
    }
    case 'current': {
      const pane = await currentPane()
      const callerCwd = process.cwd()
      if (pane.taskCwd && pane.taskCwd !== callerCwd) {
        console.error(`munni: Caller directory ${callerCwd} differs from Task directory ${pane.taskCwd}. Verify the worktree before editing.`)
      }
      if (values.json) console.log(JSON.stringify({ ...pane, callerCwd }))
      else printPanes(pane, false)
      return
    }
    case 'split': {
      const paneId = values.pane as string | undefined
      const direction = values.direction as SplitDirection
      if (Boolean(values.current) === (paneId !== undefined) || !splitDirections.includes(direction)) {
        throw new UsageError(help)
      }
      printPanes(await request('pane.split', {
        target: paneId === undefined ? { sessionId: (await currentPane()).sessionId } : { paneId },
        direction, taskId: values.task as string | undefined, name: values.name as string | undefined, cwd: pathOption(values.cwd),
      }), values.json)
      return
    }
    case 'create': {
      const taskId = values.task as string | undefined
      printPanes(await request('tab.create', {
        taskId,
        name: values.name as string | undefined, cwd: pathOption(values.cwd), fromCwd: process.cwd(),
      }), values.json)
      return
    }
    case 'rename':
      return request('tab.rename', { tabId: id, name })
    case 'focus':
      printFocus(group === 'pane' ? await request('pane.focus', { paneId: id }) : await request('tab.focus', { tabId: id }))
      return
    case 'close':
      if (group === 'pane') return request('pane.close', { paneId: id })
      return request('tab.close', { tabId: id })
  }
}
