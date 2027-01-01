import type { AgentIdentity, AgentSignal, AgentState, TerminalFrame, WaitKind } from '../shared/types'
import type { CodexEvent } from '../runtime/codex-live'
import type { ProgramStatus } from '../runtime/screen'

const programStates: Record<ProgramStatus, AgentState> = {
  idle: 'idle', working: 'running', blocked: 'waiting', done: 'done', error: 'error', clear: 'idle',
}

// The title is private to the terminal server. Ignore arbitrary task names.
export function titleCue(agent: AgentIdentity['provider'], title: string) {
  if (agent === 'codex') {
    if (/\bAction Required\b/.test(title)) return 'waiting'
    if (/(?:^|\s)[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏](?:\s|$)/u.test(title)) return 'running'
  } else if (/^[\u2800-\u28ff◐-◓]\s/u.test(title)) return 'running'
}

function activityLine(line: string) {
  if (/^[›❯]/u.test(line)) return false
  if (/(?:^|[·•(]\s*)esc to (?:interrupt|stop)(?:[) ·•]|$)/i.test(line)) return true
  if (!/^(?:[•◦]\s+|Working |Thinking |Running )/u.test(line) || line.includes('Reconnect failed')) return false
  return / \((?:\d+[hm] )*\d+s(?: • [^)]+ to interrupt)?\)(?: · .*)?$/u.test(line)
}

// Codex can animate braille dots in the space just after the prompt.
const isComposer = (line: string) => /^[›❯](?![\s\u2800-\u28ff]*\d+\.\s)(?:[\s\u2800-\u28ff]|$)/u.test(line)

// The input and its footer are visible during a turn, including while the
// terminal redraws on focus or resize. Compare only output above the controls.
function outputLine(lines: string[]) {
  const prompt = lines.map(isComposer).lastIndexOf(true)
  const end = prompt < 0 ? lines.length : prompt
  for (let i = end - 1; i >= 0; i--) {
    const line = lines[i]
    if (isComposer(line)) break
    if (!activityLine(line) && !/^[-─━═\s]+$/u.test(line)) return line
  }
}

// Only inspect current TUI controls, never scrollback, past prompts or chat text.
// These cues cover terminals without hooks (e.g. a shared Codex daemon).
function controls(lines: string[], mode: 'activity' | 'composer' = 'activity') {
  // The composer and queued follow-ups can push the active timer well above
  // the last five lines. A newer response retires an older status line.
  let prompt = -1
  let working = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (prompt < 0 && isComposer(line)) prompt = i
    if (activityLine(line)) {
      working = i
      break
    }
    if (/^(?:[•◦■✗✓]\s+(?!Queued follow-up inputs|Messages to be submitted)|▸?\s*Worked for )/u.test(line)) break
  }
  // Ignore approvals quoted in the editable input itself, too.
  const live = lines.slice(Math.max(prompt + 1, working))
  const footer = live.slice(-5).join(' ')
  // The shared daemon can defer startup hook trust until the first prompt.
  // Its scoped OSC report is intentionally excluded from global agent status.
  if (/enter confirm\s*·\s*esc skip/i.test(footer) &&
      live.some(line => /^[›❯]?\s*\d+\.\s+(Review hooks|Trust all and continue)/i.test(line))) return 'waiting'
  if (/enter to (?:submit (?:your )?(?:answer|all)|select an option)|tab to add notes/i.test(footer) ||
      /(?:enter to (?:confirm|submit|select|accept)|press enter to continue).*esc to (?:cancel|go back|dismiss)/i.test(footer) ||
      (/esc (?:to )?(?:cancel|back)|\(esc\)/i.test(footer) && live.some(line =>
        /^[›❯]?\s*1\.\s+(?:Yes|Allow|Approve)\b/i.test(line))) ||
      (/\bYes, proceed \(y\)/i.test(live.join(' ')) && /\(esc\)/i.test(footer))) return 'waiting'
  if (working >= 0) return 'running'
  // The banner ends the old activity, but a new prompt below it is usable.
  const notices = mode === 'composer' ? lines.slice(prompt + 1) : lines
  if (notices.slice(-5).some(line => /^(?:[■•]\s*)?(?:interrupted ·|conversation interrupted|user interrupted)/i.test(line))) return 'interrupted'
  if (prompt >= 0) return 'ready'
}

function tail(frame: TerminalFrame) {
  return frame.lines.map(row => row.map(run => run.text).join('').trim()).filter(Boolean).slice(-14)
}

export function screenCue(frame: TerminalFrame, mode?: 'activity' | 'composer') {
  return controls(tail(frame), mode)
}

// A foreground CLI can be idle between turns. Keep its process identity,
// progress and unacknowledged completion separate.
export class AgentActivity {
  state: AgentState = 'idle'
  private waitInfo?: { kind: WaitKind; since: number }
  private reported?: { state: AgentState; seen: boolean; kind?: WaitKind }
  private prompted = false
  private finished?: 'screen' | 'hook'
  private runningOutput?: string
  private sawSpinner = false
  private hookTurn = false
  private screenPrompt = false
  private candidate?: { output?: string; since: number; idle: boolean }
  private lastSequence = -1
  private submitted = false
  private lastCompletion?: string

  constructor(private readonly changed: (state: AgentState) => void, private readonly waitChanged?: () => void) {}

  // The managed lease owns this activity instance. PTY/OSC updates and
  // late hooks must not move its turn backwards, even after acknowledgement.
  private liveTurn?: string
  private ended?: Set<string>
  private readonly pending = new Map<string | number, WaitKind>()

  private retire(id: string) {
    const ended = this.ended ??= new Set()
    ended.add(id)
    if (ended.size > 256) ended.delete(ended.values().next().value!)
  }

  live({ method, params, id }: CodexEvent) {
    const turn = params.turn as { id?: string; status?: string } | undefined
    const turnId = turn?.id ?? params.turnId
    if (id === undefined && method === 'serverRequest/resolved') {
      const key = params.requestId
      if ((typeof key === 'number' || typeof key === 'string') && this.pending.delete(key) && this.liveTurn)
        this.report(this.pending.size ? 'blocked' : 'working', this.pending.values().next().value)
      return
    }
    if (typeof turnId !== 'string' || !turnId || this.ended?.has(turnId)) return
    if (id !== undefined) {
      if (this.liveTurn && this.liveTurn !== turnId) return
      this.liveTurn = turnId
      this.pending.set(id, method === 'item/tool/requestUserInput' ? 'question' : 'permission')
      this.report('blocked', this.pending.values().next().value)
    } else if (method === 'turn/started' && this.liveTurn !== turnId) {
      if (this.liveTurn) this.retire(this.liveTurn)
      this.liveTurn = turnId
      this.pending.clear()
      this.prompted = false
      // The prior turn may also have reported working underneath a Task prompt.
      this.reported = undefined
      this.report('working')
    } else if (method === 'turn/completed') {
      this.retire(turnId)
      if (this.liveTurn !== turnId) return
      this.liveTurn = undefined
      this.pending.clear()
      const interrupted = turn?.status !== 'completed'
      this.report(interrupted ? 'error' : 'done')
      return { turnId, interrupted }
    }
  }

  // A Task question can stay open while the CLI keeps working.
  get wait() {
    return this.waitInfo && this.prompted && this.reported?.state === 'running'
      ? { ...this.waitInfo, running: true as const } : this.waitInfo
  }

  private set(state: AgentState, kind?: WaitKind) {
    if (state === this.state) {
      if (this.waitInfo && kind && this.waitInfo.kind !== kind) {
        this.waitInfo = { kind, since: Date.now() }
        this.waitChanged?.()
      }
      return
    }
    this.waitInfo = state === 'waiting' ? { kind: kind ?? 'input', since: Date.now() } : undefined
    this.state = state
    this.candidate = undefined
    this.changed(state)
  }

  get reporting() {
    return this.reported !== undefined
  }

  // An OSC 7501 report owns this foreground agent's state until it exits.
  // Keep the last report separate from the visible badge so repeated 'done'
  // reports cannot recreate an already acknowledged notification.
  report(status: ProgramStatus, kind?: WaitKind) {
    if (status === 'clear' && !this.reporting) return
    const state = programStates[status]
    if (state === 'waiting') kind ??= 'input'
    if (state === this.reported?.state && kind === this.reported.kind) return
    const wasRunning = this.reported?.state === 'running'
    this.reported = { state, seen: false, kind }
    this.candidate = this.runningOutput = undefined
    if (!this.prompted) this.set(state, kind)
    else if (wasRunning !== (state === 'running')) this.waitChanged?.()
  }

  signal(signal: AgentSignal | 'request' | 'resolved' | 'seen', kind?: WaitKind) {
    // Munni Task requests and local acknowledgement are independent of CLI hooks.
    if (this.reporting && signal !== 'request' && signal !== 'resolved' && signal !== 'seen') return
    switch (signal) {
      case 'submit':
        this.submitted = true
        this.finished = this.candidate = this.runningOutput = undefined
        this.hookTurn = true
        this.prompted = this.sawSpinner = this.screenPrompt = false
        this.set('running')
        break
      case 'request':
        this.prompted = true
        this.set('waiting')
        break
      case 'permission':
        this.finished = undefined
        this.set('waiting', kind ?? 'permission')
        break
      case 'resolved':
        if (this.prompted) {
          this.prompted = false
          if (this.reported) this.set(this.reported.seen ? 'idle' : this.reported.state, this.reported.kind)
          else this.set(this.hookTurn ? 'running' : 'idle')
        }
        break
      case 'stop':
        this.finish('hook')
        break
      case 'interrupt':
        this.reset()
        break
      case 'seen':
        if (this.state === 'done' || this.state === 'error') {
          if (this.reported) this.reported.seen = true
          this.set('idle')
        }
        break
    }
  }

  input(data: string) {
    if (this.reporting) return
    if (data === '\x03') this.signal('interrupt')
    const enter = data.endsWith('\r') || data.endsWith('\n')
    if (enter) {
      this.finished = undefined
      this.submitted = true
    }
    if (this.state === 'waiting' && !this.screenPrompt && (enter || (!this.prompted && data === '\x1b'))) {
      this.prompted = false
      this.set('running')
    }
  }

  private reset() {
    this.submitted = false
    this.finished = this.candidate = this.runningOutput = undefined
    this.hookTurn = this.sawSpinner = this.prompted = this.screenPrompt = false
    this.set('idle')
  }

  private finish(source: 'hook' | 'screen') {
    // A late Stop confirms the same turn, even if already acknowledged.
    if (this.finished) {
      if (source === 'hook') this.finished = source
      return
    }
    this.finished = source
    this.runningOutput = this.candidate = undefined
    this.submitted = this.hookTurn = this.sawSpinner = this.screenPrompt = false
    this.set(this.prompted ? 'waiting' : 'done')
  }

  private checkCompletion() {
    if (!this.candidate) return
    const elapsed = Date.now() - this.candidate.since
    // A resize can briefly hide the spinner. Only a stable, ready composer
    // with no new answer can return a hookless turn to idle without a notice.
    if (this.candidate.idle) {
      if (elapsed >= 5000) this.reset()
    } else if (elapsed >= (this.hookTurn ? 1500 : 500)) this.finish('screen')
  }

  observe(sequence: number, frame: () => TerminalFrame, titleState?: ReturnType<typeof titleCue>) {
    if (this.reporting) return
    if (sequence === this.lastSequence) {
      // A partial redraw must not produce a completion notification.
      this.checkCompletion()
      return
    }
    this.lastSequence = sequence
    // Sample the output once when the title starts spinning. Subsequent
    // title-only ticks don't need a frame.
    const lines = !titleState || (titleState === 'running' && !this.sawSpinner) ? tail(frame()) : []
    const cue = titleState ?? controls(lines)
    const completion = lines.slice(-6).reverse().find(line => /^[▸•✻]?\s*Worked for <?\d/i.test(line))
    const shortTurn = this.submitted && completion && completion !== this.lastCompletion
    if (completion) this.lastCompletion = completion
    if (cue !== 'ready') this.candidate = undefined
    if (cue === 'waiting') {
      this.finished = undefined
      this.screenPrompt = true
      this.set('waiting')
      return
    }
    if (this.screenPrompt && !this.prompted) this.set('running')
    this.screenPrompt = false
    // A live spinner can correct a screen-only guess, even after 'seen'.
    // A real Stop hook can precede the CLI removing its last spinner.
    if (cue === 'running' && this.finished === 'screen') this.finished = undefined
    if (this.prompted || this.finished) return
    // Permission prompts can be answered by a shortcut, another client or
    // automatic approval. Fresh activity supersedes that transient wait.
    if (cue === 'running') {
      if (lines.length) this.runningOutput = outputLine(lines) ?? this.runningOutput
      this.sawSpinner = true
      this.set('running')
    } else if (cue === 'interrupted') this.signal('interrupt')
    else if (cue === 'ready') {
      if (!shortTurn && !this.candidate && !(this.sawSpinner && this.state === 'running')) return
      const output = outputLine(lines)
      // Streaming output restarts the timer. Repainting the cursor or footer
      // while the answer is unchanged does not.
      if (!this.candidate || this.candidate.output !== output) {
        const idle = !output || (output === this.runningOutput && !shortTurn)
        this.candidate = idle && this.hookTurn ? undefined : { output, idle, since: Date.now() }
      }
      this.checkCompletion()
    }
  }
}
