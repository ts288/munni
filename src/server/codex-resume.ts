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

// A shared server doesn't identify which TUI requested an in-app switch.
// Losing eligibility is safe. PTY text must never select the next thread.
export class CodexSwitch {
  private prefix: string | undefined = ''
  private hasArgument = false
  private pasting = false
  private partialMarker = ''
  private readonly commands = ['/resume', '/fork', '/new', '/clear']

  input(data: string, frame: () => TerminalFrame) {
    const text = this.partialMarker + data
    this.partialMarker = ''
    for (let i = 0; i < text.length; i++) {
      const key = text[i]
      if (key === '\x1b') {
        // A paste can span several writes. Only Enter outside the delimiters
        // submits a command, even if the pasted text contains a whole line.
        const marker = this.pasting ? '\x1b[201~' : '\x1b[200~'
        if (text.startsWith(marker, i)) {
          this.pasting = !this.pasting
          i += marker.length - 1
          continue
        }
        if (text.length - i < marker.length && marker.startsWith(text.slice(i))) {
          this.partialMarker = text.slice(i)
          break
        }
      }
      if (!this.pasting && (key === '\x03' || key === '\x15')) {
        this.prefix = ''
        this.hasArgument = false
      } else if (!this.pasting && (key === '\x7f' || key === '\b')) {
        if (!this.hasArgument) this.prefix = this.prefix?.slice(0, -1)
      } else if (!this.pasting && (key === '\r' || key === '\n')) {
        const typed = this.commands.includes(this.prefix ?? '')
        this.prefix = ''
        this.hasArgument = false
        if (typed) return true
        const rows = frame().lines
        const composer = rows.findLast(row => /^\s*[›❯]/u.test(row.map(run => run.text).join('')))
        if (composer && /^\s*[›❯]\s*\/(?:resume|fork|new|clear)(?:\s|$)/u.test(composer.map(run => run.text).join('')))
          return true
      } else if (this.prefix !== undefined && !this.hasArgument) {
        if (key === ' ' && this.commands.includes(this.prefix)) {
          this.hasArgument = true
          continue
        }
        const next = this.prefix + key
        this.prefix = this.commands.some(command => command.startsWith(next)) ? next : undefined
      }
    }
    return false
  }
}
