import { UsageError } from './common'
import { layoutCommand } from './layout'
import { planCommand } from './plan'
import { sessionCommand } from './session'
import { taskCommand } from './task'

async function main(args: string[]) {
  const [group, command, ...rest] = args
  if (group === 'plan') return planCommand(command, rest)
  if (group === 'task') return taskCommand(command, rest)
  if (group === 'pane' || group === 'tab') return layoutCommand(group, command, rest)
  if (group === '--help' || !group) {
    console.log('Usage: munni <session|task|plan|pane|tab> <command>\n\nRun munni <group> --help for commands.')
    return
  }
  if (group === 'session') return sessionCommand(command, rest)
  throw new UsageError('Unknown command. See munni --help.')
}

void main(process.argv.slice(2)).catch((error: Error) => {
  console.error(`munni: ${error.message}`)
  process.exitCode = error instanceof UsageError ? 2 : 1
})
