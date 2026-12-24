import { statSync } from 'node:fs'
import { dirname } from 'node:path'
import type { TerminalFrame } from '../shared/types'
import { screenCue } from './agent-activity'
import { codexOwnsThread, writerLock } from '../runtime/codex-writer'

// Match the active lock control and footer together. A past message quoting
// Codex's instructions in a normal conversation must never trigger input.
function lockPrompt(frame: TerminalFrame) {
  const text = frame.lines.map(row => row.map(run => run.text).join('')).join(' ').replace(/\s+/g, ' ').trim()
  return /🔒\s*This conversation is open in another app r to retry Close it there and press R to continue here\. r retry f fork(?: [^›❯]*)?$/u.test(text)
}

function released(path: string) {
  try {
    return statSync(dirname(path)).isDirectory() && !statSync(path, { throwIfNoEntry: false })
  } catch {
    return false
  }
}

// Only created for Munni's own explicit --no-daemon resume. The screen may
// stay unchanged for a long time while another process releases the writer.
export class CodexResume {
  private sequence = -1
  private locked = false
  private ready = false
  private nextCheck = 0
  private checks = 0
  private checking = false
  private allowRetry = true

  constructor(private conversationId: string) {}

  userInput(data: string, sequence: number) {
    this.allowRetry = false
    return this.locked && this.sequence === sequence && /^[rR]$/.test(data)
  }

  observe(sequence: number, frame: () => TerminalFrame, pid: number, retry: () => void, verified: () => void) {
    if (this.checks >= 5) return
    if (sequence !== this.sequence) {
      this.sequence = sequence
      const current = frame()
      this.ready = screenCue(current) === 'ready'
      this.locked = !this.ready && lockPrompt(current)
      if (this.ready) this.allowRetry = false
    }
    if (this.locked && this.allowRetry && released(writerLock(this.conversationId))) {
      this.allowRetry = false
      retry()
      return
    }
    if (!this.ready || this.checking || Date.now() < this.nextCheck) return
    this.checking = true
    this.nextCheck = Date.now() + 1000
    this.checks++
    void codexOwnsThread(pid, this.conversationId).then(matches => {
      if (matches && !this.locked) verified()
    }).catch(error => console.error('Could not verify resumed Codex terminal', error))
      .finally(() => { this.checking = false })
  }
}
