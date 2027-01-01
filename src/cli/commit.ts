import { hashPattern, repositoryIdentity } from '../runtime/git-status'
import { currentLink } from './caller'
import { boolean, parse, request, string, UsageError } from './common'

const usage = 'munni commit register (--request ID | --task ID) --sha FULL_SHA [--worktree ID] [--json]'

export async function commitCommand(command: string, args: string[], cwd = process.cwd()) {
  if (!command || command === '--help' || args.includes('--help')) return console.log(usage)
  const { values, positionals } = parse(args, {
    request: string,
    task: string,
    sha: string,
    worktree: string,
    json: boolean,
  })
  const { request: id, task, sha, worktree } = values
  if (
    command !== 'register' ||
    positionals.length ||
    (id === undefined) === (task === undefined) ||
    !(id || task) ||
    typeof sha !== 'string' ||
    !hashPattern.test(sha)
  )
    throw new UsageError(usage)
  const link = await currentLink()
  const { worktreeId } = await repositoryIdentity(cwd)
  if (worktree !== undefined && worktree !== worktreeId)
    throw new UsageError('The selected worktree differs from the current directory')
  const owner = id ? { requestId: String(id) } : { taskId: String(task) }
  const result = await request('commit.register', { link, sha, worktreeId, ...owner })
  console.log(values.json ? JSON.stringify(result) : result.repository + ' ' + result.sha)
}
