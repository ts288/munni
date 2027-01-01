import { commitCommand } from './commit'
import { requestCommand } from './requests'
import { contextCommand } from './context'
import { inboxCommand } from './inbox'
import { testCommand } from './test-results'
import { UsageError } from './common'
import { layoutCommand } from './layout'
import { planCommand } from './plan'
import { sessionCommand } from './session'
import { taskCommand } from './task'

async function main(args: string[]) {
  const [group, command, ...rest] = args
  if (group === '_codex' && command) return (await import('./codex.js')).launchCodex(command, rest)
  if (group === 'commit') return commitCommand(command, rest)
  if (group === 'request') return requestCommand(command, rest)
  if (group === 'inbox') return inboxCommand(command, rest)
  if (group === 'context') return contextCommand(command, rest)
  if (group === 'test') return testCommand(command, rest)
  if (group === 'plan') return planCommand(command, rest)
  if (group === 'task') return taskCommand(command, rest)
  if (group === 'pane' || group === 'tab') return layoutCommand(group, command, rest)
  if (group === '--help' || !group) {
    console.log('Usage: munni <session|request|commit|task|plan|context|inbox|test|pane|tab> <command>\n\nRun munni <group> --help for commands.')
    return
  }
  if (group === 'session') return sessionCommand(command, rest)
  throw new UsageError('Unknown command. See munni --help.')
}

void main(process.argv.slice(2)).catch((error: Error) => {
  console.error(`munni: ${error.message}`)
  process.exitCode = error instanceof UsageError ? 2 : 1
})
