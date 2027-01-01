import type { TerminalFrame } from '../shared/types'

// Follow foreground shell command boundaries. zsh/zle and bash/readline
// disable bracketed paste after Enter and re-enable it at the next prompt.
// OSC 133 supplies explicit start/end markers on integrated shells.
export class ShellActivity {
  private tail = ''
  private editing = false
  private submitted = false
  private running = false
  private waiting = false
  private inspected = -1
  private version = 0
  private alternate = false

  constructor(private readonly notify: (state: 'done' | 'waiting') => void) {}

  // Track command changes without retaining text or invalidating
  // a review on every new line of output from the same job.
  get review() {
    return { editing: this.editing, running: this.running || this.alternate,
      waiting: this.waiting, version: this.version }
  }

  input(data: string) {
    if (data.includes('\x03')) {
      this.reset()
      return
    }
    if (this.running) {
      if (/[\r\nyYnN]/.test(data)) this.waiting = false
      return
    }
    if (data === '\x15') this.editing = false
    else if (data && !/^\x1b\[[IO]$/.test(data) && data.trim()) this.editing = true
    if (/[\r\n]$/.test(data)) {
      this.submitted = this.editing
      this.editing = false
    }
  }

  reset() {
    this.version++
    this.tail = ''
    this.editing = this.submitted = this.running = this.waiting = this.alternate = false
  }

  output(data: string) {
    if (!this.tail && !data.includes('\x1b')) return
    const text = this.tail + data
    const markers = /\x1b\[\?(2004|1049)([lh])|\x1b\]133;([CD])(?:;\d+)?(?:\x07|\x1b\\)/g
    for (const match of text.matchAll(markers)) {
      if (match[1] === '1049') {
        this.alternate = match[2] === 'h'
        continue
      }
      if (this.alternate) continue
      if (match[3] === 'C' || (match[2] === 'l' && this.submitted)) {
        if (!this.running) this.version++
        this.running = true
        this.submitted = false
      } else if (this.running && (match[3] === 'D' || match[2] === 'h')) {
        this.running = this.waiting = false
        this.notify('done')
      }
    }
    // Only retain possible partial markers across PTY chunks, never input.
    this.tail = text.match(/\x1b(?:\[\??[0-9]{0,4}|\][0-9;]{0,12}[CD]?[;0-9]{0,8}\x1b?)?$/)?.[0] ?? ''
  }

  observe(sequence: number, frame: () => TerminalFrame) {
    if (!this.running || this.alternate || this.waiting || this.inspected === sequence) return
    this.inspected = sequence
    const { lines, y } = frame()
    const prompt = lines[y]?.map(run => run.text).join('').trim()
    if (prompt && /(?:[\[(]\s*(?:y\/n|n\/y|yes\/no(?:\/\[fingerprint\])?)\s*[\])][:?]?|(?:password|passphrase|암호|비밀번호)\s*:)\s*$/i.test(prompt)) {
      this.waiting = true
      this.notify('waiting')
    }
  }
}
