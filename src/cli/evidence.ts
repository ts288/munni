import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import type { Evidence } from '../shared/work'
import { boolean, string, UsageError } from './common'

export const evidenceOptions = { git: boolean, screenshot: string, log: string, original: string }
export type Options = Record<string, string | boolean | undefined>

function file(path: string, limit: number) {
  const stat = statSync(path)
  if (!stat.isFile() || stat.size > limit) throw new UsageError('Expected a file of at most ' + limit + ' bytes: ' + path)
  return readFileSync(path)
}

function gitSnapshot(cwd: string, full: boolean) {
  function git(...args: string[]) {
    const result = spawnSync('git', ['--no-optional-locks', ...args], {
      cwd, encoding: 'utf8', timeout: 4000, maxBuffer: 256 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    })
    if (result.error && result.stdout) return result.stdout.slice(0, 65536) + '\n[truncated]'
    return result.status === 0 ? result.stdout.trimEnd() : undefined
  }
  if (git('rev-parse', '--is-inside-work-tree') !== 'true') {
    if (full) throw new UsageError('Cannot capture Git evidence in ' + cwd)
    return undefined
  }
  const head = git('rev-parse', '--verify', 'HEAD') ?? ''
  const branch = git('branch', '--show-current') ?? ''
  const status = git('status', '--short') ?? '[status unavailable]'
  const diff = full ? git('diff', '--no-ext-diff', '--no-textconv', ...(head ? ['HEAD'] : []), '--') : ''
  return { cwd, head, branch, status: status.slice(0, 65536), diff: diff ?? '[diff unavailable]' }
}

export function evidence(values: Options, cwd: string, capturedLog?: string): Evidence | undefined {
  const data: Evidence = {}
  if (typeof values.original === 'string') data.original = values.original
  if (typeof values.log === 'string') data.log = file(values.log, 128 * 1024).toString('utf8')
  if (capturedLog !== undefined) data.log = capturedLog
  if (typeof values.screenshot === 'string') {
    const bytes = file(values.screenshot, 1536 * 1024)
    const mime = bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'png'
      : bytes.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'jpeg' : undefined
    if (!mime) throw new UsageError('Screenshot must be a PNG or JPEG')
    data.screenshot = 'data:image/' + mime + ';base64,' + bytes.toString('base64')
  }
  if (values.git || capturedLog !== undefined) {
    const git = gitSnapshot(cwd, !!values.git)
    if (git) data.git = git
  }
  return Object.keys(data).length ? data : undefined
}
