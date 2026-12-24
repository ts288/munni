import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { conversationKey } from './conversation-store'

const run = promisify(execFile)

export function writerLock(conversationId: string) {
  conversationKey({ provider: 'codex', conversationId })
  return join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'thread-writer-locks', conversationId + '.lock')
}

async function listFiles(args: string[]) {
  const lsof = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof'
  const { stdout } = await run(lsof, ['-nP', '-w', '-a', ...args], { timeout: 1500, maxBuffer: 128 * 1024 })
  return stdout
}

// A lock file alone does not identify a terminal. With --no-daemon the
// writer of this exact thread and our login shell must share a real TTY.
export async function codexOwnsThread(shellPid: number, conversationId: string, list = listFiles) {
  if (!Number.isSafeInteger(shellPid) || shellPid <= 0) return false
  try {
    const lock = writerLock(conversationId)
    const owner = await list(['-Fpcn', lock])
    const pids = owner.match(/^p\d+$/gm)
    if (pids?.length !== 1 || !/^ccodex$/m.test(owner) || !owner.split('\n').includes('n' + lock)) return false
    const pid = pids[0].slice(1)
    const files = await list(['-p', shellPid + ',' + pid, '-d', '0', '-Fpn'])
    const terminals = new Map<string, string>()
    let processId = ''
    for (const line of files.split('\n')) {
      if (/^p\d+$/.test(line)) processId = line.slice(1)
      if (/^n\/dev\/(?:tty[\w-]+|pts\/\d+)$/.test(line)) terminals.set(processId, line.slice(1))
    }
    return terminals.has(pid) && terminals.get(pid) === terminals.get(String(shellPid))
  } catch {
    // A race with exit, unreadable file or unavailable lsof is not evidence.
    return false
  }
}
