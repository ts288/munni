import type { TaskPatch } from '../shared/types'
import { createLinkedTask, linkTask } from '../shared/task-link'
import { currentLink } from './caller'
import { boolean, parse, parseRevision, pathOption, request, string, UsageError } from './common'

const taskUsage = {
  list: 'list [--project <directory>] [--json]',
  show: 'show <task-id> [--json]',
  create: 'create --title <title> [--current] [--project <directory>] [--parent <task-id>] [--cwd <directory>] [--description <text>] [--json]',
  update: 'update <task-id> [--title <title>] [--description <text>] [--status <status> --revision <number>] [--cwd <directory> | --inherit-cwd] [--parent <task-id> | --root] [--json]',
  attach: 'attach <task-id> (<session-id> | --current)',
  remember: 'remember <task-id> <codex|claude> <conversation-id>',
  detach: 'detach <task-id> <session-id>',
  delete: 'delete <task-id>',
} as const

export async function taskCommand(command: string | undefined, args: string[]) {
  if (!command || command === '--help') {
    console.log('Usage: munni task <command>\n\n' + Object.values(taskUsage).join('\n'))
    return
  }
  if (!Object.hasOwn(taskUsage, command)) throw new UsageError('Unknown Task command. See munni task --help.')
  const help = `Usage: munni task ${taskUsage[command as keyof typeof taskUsage]}`
  const editing = command === 'create' || command === 'update'
  const { values, positionals } = parse(args, {
    help: boolean,
    ...(command === 'create' || command === 'attach' ? { current: boolean } : {}),
    ...(['list', 'show', 'create', 'update'].includes(command) ? { json: boolean } : {}),
    ...(['list', 'create'].includes(command) ? { project: string } : {}),
    ...(editing ? { title: string, description: string, cwd: string, parent: string } : {}),
    ...(command === 'update' ? { status: string, revision: string, 'inherit-cwd': boolean, root: boolean } : {}),
  })
  if (values.help) {
    console.log(help)
    return
  }
  const expected = command === 'remember' ? 3 : command === 'create' || command === 'list' ? 0
    : (command === 'attach' && !values.current) || command === 'detach' ? 2 : 1
  if (positionals.length !== expected) throw new UsageError(help)
  const [taskId, sessionId] = positionals
  const projectId = pathOption(values.project)
  switch (command) {
    case 'list': {
      const list = await request('task.list', { projectId })
      if (values.json) console.log(JSON.stringify(list))
      else {
        console.log('ID\tTITLE\tPROJECT\tPARENT\tSTATUS\tDIRECTORY')
        for (const task of list) {
          console.log([task.id, task.title, task.projectId, task.parentTaskId ?? '-', task.status, task.effectiveWorkingDirectory].join('\t'))
        }
      }
      return
    }
    case 'show': {
      const detail = await request('task.show', { taskId })
      console.log(JSON.stringify(detail, null, values.json ? undefined : 2))
      return
    }
    case 'delete':
      return request('task.delete', { taskId })
    case 'remember': {
      const provider = positionals[1]
      if (provider !== 'codex' && provider !== 'claude') throw new UsageError(help)
      await request('agent.remember', { taskId, provider, conversationId: positionals[2] })
      console.log('Saved conversation link for Task ' + taskId)
      return
    }
    case 'attach':
      if (values.current) await linkTask(request, await currentLink(), taskId)
      else await request('task.attach', { taskId, sessionId })
      console.error('munni: Task attached. The shell directory is unchanged. Verify pwd and the Git worktree before editing.')
      return
    case 'detach':
      return request('task.detach', { taskId, sessionId })
  }
  if ((values['inherit-cwd'] && values.cwd !== undefined) || (values.root && values.parent !== undefined)) {
    throw new UsageError(help)
  }
  const patch: TaskPatch = {
    title: values.title as string | undefined,
    description: values.description as string | undefined,
    status: values.status as TaskPatch['status'],
    parentTaskId: values.root ? null : values.parent as string | undefined,
    workingDirectory: values['inherit-cwd'] ? null : pathOption(values.cwd),
  }
  if (command === 'create' && !patch.title) throw new UsageError(help)
  if (command === 'update' && Object.values(patch).every(value => value === undefined)) throw new UsageError(help)
  const revision = values.revision !== undefined || patch.status !== undefined ? parseRevision(values.revision) : undefined
  const input = { ...patch, title: patch.title!, projectId, from: process.cwd() }
  const task = command === 'create'
    ? values.current ? await createLinkedTask(request, await currentLink(), input) : await request('task.create', input)
    : await request('task.update', { taskId, patch, revision })
  if (values.json) console.log(JSON.stringify(task))
  else if (command === 'create') console.log(task.id)
}
