import { randomUUID } from 'node:crypto'
import { afterSend, uncertainDelivery } from '../shared/quick'
import type {
  ChatEdit,
  ChatResponse,
  ChatSnapshot,
  ChatSource,
  ChatView,
  Editor,
  QuickSettings,
  QuickTarget,
  RequestTarget,
  Suggestion,
} from '../shared/quick'
import { validateResume, type Resume } from '../shared/context-recovery'
import type { Display } from './screens'
import { LostServerReply, type ServerClient } from './server-client'
import { evidence, instruction } from './context-recovery'
import { draftMode, predict, suggestion } from './draft-predictor'

type State = {
  target: QuickTarget
  token: string
  editor: Editor
  editedAt?: number
  terminalSubmitAt?: number
  lease: number
  openRequests?: Set<string>
  owner?: Display
  taskId?: string
  version?: string
  seen?: string
  pending?: { id: string; text: string; revision: number }
  unsent?: { id: string; text: string }
  ref?: string
  suggestion?: Suggestion
  previous?: string
  shown?: boolean
  evidence?: string
  resume?: Resume
  job?: AbortController
  requestKey?: string
}
type SessionReads = {
  next: number
  applied: number
  removed?: boolean
  pending: Map<string, { serial: number; source: Promise<ChatSource> }>
}
const blank = (): Editor => ({ text: '', start: 0, end: 0, composing: false, revision: 0, memo: '' })
const same = (a?: QuickTarget, b?: QuickTarget) =>
  !!a && a.sessionId === b?.sessionId && a.tabId === b.tabId && a.paneId === b.paneId
function target({ sessionId, tabId, paneId }: QuickTarget) {
  return { sessionId, tabId, paneId }
}
function clear(s: State) {
  s.suggestion = s.previous = s.shown = undefined
}
function invalidate(s: State) {
  s.job?.abort()
  s.resume = s.evidence = s.seen = undefined
  clear(s)
}

function recoverSend(s: State, uncertain = false) {
  const pending = s.pending
  if (!pending) return
  s.pending = undefined
  // An unknown delivery must not put a duplicate back under the Enter key.
  // A newer draft, including an active IME composition, also takes precedence.
  if (uncertain || s.editor.text || s.editor.composing || s.editor.revision !== pending.revision) {
    s.unsent = pending
    return
  }
  const { text } = pending
  s.editor = { ...s.editor, text, start: text.length, end: text.length, revision: s.editor.revision + 1 }
}

// Desktop memory only. The terminal server sees text on explicit send, never on edit.
export class Chat {
  private states = new Map<string, State>()
  private subscriptions = new Map<Display, Set<string>>()
  private views = new Map<Display, ChatView>()
  private active?: ChatView
  private archived = new Map<string, Pick<State, 'editor' | 'unsent'>>()
  private departure?: { run?: () => void; timer: NodeJS.Timeout }
  private reads = new Map<string, SessionReads>()
  private predictions = new Set<AbortController>()
  private responding = new Set<string>()

  constructor(
    private client: Pick<ServerClient, 'request'>,
    private settings: () => QuickSettings,
    private focused: (display: Display) => boolean,
    private notify: (display: Display, id: string) => void,
    private predictionChanged: (running: boolean) => void,
    private generate = predict,
    private delay = 400
  ) {}

  get predicting() {
    return this.predictions.size > 0
  }

  changed(id: string, except?: Display) {
    for (const [display, ids] of this.subscriptions) if (display !== except && ids.has(id)) this.notify(display, id)
  }
  historyChanged(id: string) {
    // A notification may arrive before the previous IPC reply. A refresh must
    // not join a read that predates the new turn or the send confirmation.
    this.reads.delete(id)
    this.changed(id)
    const s = this.states.get(id)
    if (!s || (!s.seen && !s.job && !s.suggestion && !s.previous && !s.resume)) return
    const version = s.version
    void this.client
      .request('chat.read', { ...s.target, main: true })
      .catch(() => undefined)
      .then((source) => {
        if (s.version !== version || this.states.get(id) !== s) return
        if (
          !source || source.conversation !== s.token ||
          !source.connected ||
          s.taskId !== source.taskId ||
          version !== source.complete?.version
        )
          invalidate(s)
      })
  }
  workChanged(taskId?: string) {
    for (const s of this.states.values())
      if (s.taskId && (!taskId || s.taskId === taskId) && (s.evidence || s.openRequests?.size)) {
        this.changed(s.target.sessionId)
      }
  }
  revoke(notify = true) {
    for (const s of this.states.values()) {
      invalidate(s)
      if (notify) this.changed(s.target.sessionId)
    }
  }
  remove(id: string) {
    const s = this.states.get(id)
    if (s) invalidate(s)
    this.states.delete(id)
    const reads = this.reads.get(id)
    if (reads) reads.removed = true
    this.reads.delete(id)
    for (const k of this.archived.keys()) if (k.startsWith(id + '/')) this.archived.delete(k)
    for (const ids of this.subscriptions.values()) ids.delete(id)
  }
  dispose() {
    clearTimeout(this.departure?.timer)
    this.departure = this.active = undefined
    this.revoke(false)
    this.views.clear()
    this.subscriptions.clear()
    this.states.clear()
    this.reads.clear()
    this.archived.clear()
  }
  release(display: Display) {
    this.blur(display)
    this.subscriptions.delete(display)
    this.views.delete(display)
    for (const s of this.states.values())
      if (s.owner === display) {
        s.owner = undefined
        s.lease++
      }
  }

  view(display: Display, view?: ChatView) {
    if (view) this.views.set(display, view)
    else this.views.delete(display)
    if (this.focused(display)) this.focus(display)
  }
  focus(display: Display, native = false) {
    // On the first show of a non-activating quick panel the native focus event
    // precedes the renderer's verified selection. Keep the blur snapshot.
    if (native && this.departure && !this.views.has(display)) return
    const next = this.views.get(display)
    const before = this.active
    if (this.departure) clearTimeout(this.departure.timer)
    const run = this.departure?.run ?? (!this.departure && before ? this.capture(before) : undefined)
    this.departure = undefined
    this.active = next
    if (before && !same(before, next)) run?.()
  }
  blur(display: Display) {
    const before = this.active
    if (!before || this.departure || !same(before, this.views.get(display))) return
    // Freeze eligibility now. A completion arriving during the window handoff
    // interval must not turn a missed departure into a request.
    const run = this.capture(before)
    this.departure = {
      run,
      timer: setTimeout(() => {
        this.departure = undefined
        for (const name of ['main', 'quick'] as const)
          if (this.focused(name)) {
            const next = this.views.get(name)
            this.active = next
            if (!same(before, next)) run?.()
            return
          }
        this.active = undefined
        run?.()
      }, this.delay),
    }
  }
  private capture(view: ChatView) {
    const s = this.states.get(view.sessionId)
    if (!this.settings().prediction || !s || !same(s.target, view) || !s.seen || s.seen !== s.version || s.pending)
      return
    const { editor, lease, version } = s
    return () => {
      void this.depart(view, s, editor, lease, version!).catch(() => {})
    }
  }
  private async current(s: State, version: string) {
    const source = await this.client.request('chat.read', { ...s.target, main: true })
    if (
      this.states.get(s.target.sessionId) !== s ||
      !source.threadId ||
      !source.connected ||
      source.taskId !== s.taskId ||
      source.conversation !== s.token ||
      !version ||
      source.complete?.version !== version ||
      s.pending ||
      !this.settings().prediction
    )
      return
    const e = await evidence(this.client, s.target, source)
    return { ...e, threadId: source.threadId, lastTurnId: source.complete.turnId }
  }
  private async depart(view: ChatView, s: State, editor: Editor, lease: number, version: string) {
    const key = JSON.stringify([version, editor.revision, lease, view.mode])
    if (s.job && s.requestKey === key) return
    s.job?.abort()
    const job = (s.job = new AbortController())
    s.requestKey = key
    const timeout = setTimeout(() => job.abort(), 32000)
    // Other sessions can still be predicting when this job finishes or is replaced.
    const finish = () => {
      if (this.predictions.delete(job) && !this.predicting) this.predictionChanged(false)
    }
    try {
      const e = await this.current(s, version)
      if (!e || job.signal.aborted || same(view, this.active) || s.seen !== version) return
      if (s.evidence !== e.key) {
        clear(s)
        s.resume = undefined
        s.evidence = e.key
      }
      const mode = draftMode(editor, view.mode === 'terminal', this.settings().shareDraft)
      const rules = e.planning && !s.resume ? instruction() : undefined
      this.predictions.add(job)
      job.signal.addEventListener('abort', finish, { once: true })
      if (this.predictions.size === 1) this.predictionChanged(true)
      const result = await this.generate(
        {
          threadId: e.threadId,
          lastTurnId: e.lastTurnId,
          facts: e.facts,
          stage: e.stage,
          instruction: rules,
          draft: mode.draft,
        },
        job.signal
      )
      if (job.signal.aborted) return
      const check = await this.current(s, version)
      if (job.signal.aborted || e.key !== check?.key || s.evidence !== e.key) return
      if (rules) s.resume = validateResume(result.resume, e.facts)
      const next = suggestion(result.prediction, mode.draft)
      if (next && s.editor.revision === editor.revision && s.lease === lease) {
        clear(s)
        s.suggestion = { ...next, reference: mode.reference }
      }
      this.changed(view.sessionId)
    } finally {
      clearTimeout(timeout)
      job.signal.removeEventListener('abort', finish)
      finish()
      if (s.job === job) s.job = undefined
    }
  }

  async summary(input: QuickTarget & { taskId: string }) {
    const s = this.states.get(input.sessionId)
    const source = await this.client.request('chat.read', { ...target(input), main: true })
    if (source.taskId !== input.taskId || !source.connected) return null
    const conversationRef = source.conversationRef
    if (
      !s?.resume ||
      !s.version ||
      !same(input, s.target) ||
      s.taskId !== input.taskId ||
      source.conversation !== s.token
    )
      return { conversationRef }
    const check = await this.current(s, s.version)
    return { conversationRef, resume: check?.planning && check.key === s.evidence ? s.resume : undefined }
  }
  async read(display: Display, view: ChatView, recover = false): Promise<ChatSnapshot> {
    if (display === 'quick' && view.mode !== 'chat') throw new Error('Invalid quick target')
    const id = view.sessionId
    const sub = this.subscriptions.get(display) ?? new Set<string>()
    this.subscriptions.set(display, sub)

    const input = { ...target(view), main: display === 'main', recover }
    const key = JSON.stringify(input)
    const reads: SessionReads = this.reads.get(id) ?? { next: 0, applied: 0, pending: new Map() }
    this.reads.set(id, reads)
    let request = reads.pending.get(key)
    if (!request) {
      request = {
        serial: ++reads.next,
        source: this.client.request('chat.read', input).finally(() => reads.pending.delete(key)),
      }
      reads.pending.set(key, request)
    }
    const source = await request.source
    const stale = () => {
      if (reads.removed || this.subscriptions.get(display) !== sub) throw new Error('Chat window closed')
      return this.reads.get(id) !== reads || request.serial < reads.applied
    }
    if (stale()) return this.read(display, view)
    reads.applied = request.serial
    sub.add(id)
    const { conversation, messages, complete, state, historyError, submitted, pending, conversationRef } = source
    const data = {
      terminalConfirmed: source.terminalConfirmed,
      requests: conversation && view.mode === 'chat' ? source.requests : undefined,
      workerRunning: conversation && view.mode === 'chat' ? source.workerRunning : undefined,
      activity: conversation && view.mode === 'chat' ? source.activity : undefined,
      conversation,
      messages,
      complete,
      state,
      historyError,
      submitted,
      pending,
      stopVersion: source.stopVersion,
      steerVersion: source.steerVersion,
      conversationRef,
    }
    if (!conversation) {
      const previous = this.states.get(id)
      if (previous) {
        invalidate(previous)
        if (previous.owner) {
          previous.owner = undefined
          previous.lease++
        }
      }
      return { ...data, editor: blank() }
    }
    let s = this.states.get(id)
    if (!s || conversation !== s.token || !same(s.target, view)) {
      if (s) {
        invalidate(s)
        if (s.ref) {
          recoverSend(s, true)
          this.archived.set(s.ref, { editor: s.editor, unsent: s.unsent })
        }
      }
      const ref = conversationRef && [id, view.tabId, view.paneId, conversationRef].join('/')
      const saved = ref && this.archived.get(ref)
      if (ref) this.archived.delete(ref)
      s = {
        target: target(view),
        token: conversation,
        editor: saved ? { ...saved.editor, composing: false } : blank(),
        unsent: saved ? saved.unsent : undefined,
        lease: 0,
      }
      this.states.set(id, s)
    }
    if (s.taskId !== source.taskId || s.version !== complete?.version) invalidate(s)
    if (conversationRef) s.ref = [id, view.tabId, view.paneId, conversationRef].join('/')
    s.taskId = source.taskId
    s.version = complete?.version
    // Only a confirmed terminal message supersedes the opposite draft.
    // Keep later edits, recovery text and the separate prediction memo.
    if (source.terminalSubmitAt !== undefined && source.terminalSubmitAt !== s.terminalSubmitAt) {
      s.terminalSubmitAt = source.terminalSubmitAt
      if (s.editor.text && !s.editor.composing && (s.editedAt ?? 0) <= source.terminalSubmitAt) {
        invalidate(s)
        s.editor = afterSend(s.editor)
      }
    }
    const received = (id: string) => submitted === id || source.received?.includes(id)
    if (s.pending && received(s.pending.id)) {
      s.pending = undefined
      clear(s)
    }
    if (s.pending && source.unconfirmed === s.pending.id) recoverSend(s, true)
    if (s.unsent && received(s.unsent.id)) s.unsent = undefined
    if (s.evidence && s.version && (s.suggestion || s.previous || s.resume)) {
      // A removed or temporarily unavailable Task invalidates its predictions.
      // Keep the chat, its draft and the active editor available.
      const expected = s.evidence
      const e = await evidence(this.client, view, source).catch(() => undefined)
      if (stale() && (this.states.get(id) !== s || s.version !== complete?.version || this.reads.get(id) !== reads))
        return this.read(display, view)
      if (s.evidence === expected && e?.key !== expected) {
        clear(s)
        s.resume = s.evidence = undefined
      }
    }
    const active =
      view.mode === 'chat' &&
      this.focused(display) &&
      same(view, this.views.get(display)) &&
      this.views.get(display)?.mode === 'chat'
    if (active) s.openRequests = new Set(data.requests?.map(r => r.ref))
    if (active && s.owner !== display) {
      const old = s.owner
      s.owner = display
      s.lease++
      if (s.editor.composing) s.editor = { ...s.editor, composing: false, revision: s.editor.revision + 1 }
      if (old) this.changed(id, display)
    }
    return {
      ...data,
      pendingText: s.pending?.text,
      unsentText: s.unsent?.text,
      deliveryUncertain: !!source.unconfirmed,
      pending: pending || !!s.pending,
      editor: s.editor,
      lease: active ? s.lease : undefined,
      suggestion: s.suggestion,
      previous: s.previous,
    }
  }
  // Cards have no access to composer contents. Reuse the active conversation
  // and window checks, without requiring an idle composer or editor revision.
  private requestTarget(display: Display, input: RequestTarget) {
    const state = this.states.get(input.sessionId)
    const view = this.views.get(display)
    if (!state || state.token !== input.conversation || !state.openRequests?.has(input.ref) ||
        state.owner !== display || !this.focused(display) || !same(state.target, input) ||
        !same(this.active, input) || this.active?.mode !== 'chat' || !same(view, input) || view?.mode !== 'chat')
      throw new Error('현재 채팅에서 요청을 다시 확인해 주세요.')
    return { ...target(input), conversation: state.token, ref: input.ref, main: display === 'main' }
  }
  async respond(display: Display, input: ChatResponse) {
    const request = this.requestTarget(display, input)
    if (this.responding.has(request.ref)) throw new Error('이미 응답을 보내고 있어요.')
    this.responding.add(request.ref)
    try {
      await this.client.request('chat.respond', { ...request, answer: input.answer })
    } catch (error) {
      if (error instanceof LostServerReply) throw new Error('응답 전달을 확인하지 못했어요. 원래 터미널을 확인해 주세요.')
      throw error
    } finally {
      this.responding.delete(request.ref)
      this.historyChanged(request.sessionId)
    }
  }
  async requestPane(display: Display, input: RequestTarget) {
    const paneId = await this.client.request('chat.requestPane', this.requestTarget(display, input))
    this.requestTarget(display, input)
    return paneId
  }
  presented(display: Display, view: ChatView, token: string, version: string) {
    const s = this.states.get(view.sessionId)
    if (
      this.subscriptions.get(display)?.has(view.sessionId) &&
      s &&
      version &&
      s.version === version &&
      s.token === token &&
      same(s.target, view) &&
      !this.departure &&
      this.focused(display) &&
      same(view, this.active) &&
      this.active?.mode === view.mode &&
      same(view, this.views.get(display))
    )
      s.seen = version
  }
  private writable(display: Display, edit: ChatEdit) {
    const s = this.states.get(edit.sessionId)
    if (
      !s ||
      !same(s.target, edit) ||
      s.token !== edit.conversation ||
      s.lease !== edit.lease ||
      s.owner !== display ||
      !same(this.active, edit) ||
      this.active?.mode !== 'chat' ||
      !this.focused(display) ||
      !same(this.views.get(display), edit) ||
      s.editor.revision !== edit.editor.revision
    )
      throw new Error('활성 입력창을 확인해 주세요.')
    return s
  }
  edit(display: Display, edit: ChatEdit) {
    const s = this.writable(display, edit)
    if (edit.action === 'shown') {
      s.shown = !!s.suggestion
      return
    }
    const { text, start, end, composing, memo } = edit.editor
    if (edit.action === 'accept' && (
      !this.settings().prediction || !s.suggestion || s.suggestion.reference || s.editor.composing ||
      s.editor.start !== s.editor.text.length || s.editor.end !== s.editor.start ||
      text !== s.editor.text + s.suggestion.text
    )) throw new Error('제안이 만료됐어요.')
    if (
      typeof text !== 'string' ||
      text.length > 32000 ||
      typeof memo !== 'string' ||
      memo.length > 500 ||
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < start ||
      end > text.length
    )
      throw new Error('Invalid edit')
    if (edit.action === 'restore') {
      if (s.editor.text || s.editor.composing || s.unsent?.text !== text) throw new Error('복원할 메시지를 확인해 주세요.')
      s.unsent = undefined
    }
    if (edit.action || (!text && s.editor.text)) clear(s)
    else if (
      s.suggestion &&
      (text !== s.editor.text || start !== s.editor.start || end !== s.editor.end || composing)
    ) {
      if (s.shown) s.previous = (s.suggestion.reference ? '' : s.editor.text) + s.suggestion.text
      s.suggestion = undefined
    }
    if (s.editor.text !== text) s.editedAt = Date.now()
    s.editor = { text, start, end, composing: !!composing, memo, revision: s.editor.revision + 1 }
    this.changed(edit.sessionId, display)
  }
  async stop(display: Display, edit: ChatEdit, stopVersion: number) {
    const s = this.writable(display, edit)
    await this.client.request('chat.stop', {
      ...s.target,
      main: display === 'main',
      conversation: s.token,
      stopVersion,
    })
  }
  async send(display: Display, edit: ChatEdit) {
    const s = this.writable(display, edit)
    const { text, composing } = s.editor
    if (composing || s.pending || !text.trim() || text !== edit.editor.text || text.trimStart().startsWith('/')) {
      throw new Error('입력을 확인해 주세요. 명령은 터미널에서 실행해 주세요.')
    }
    const sendId = randomUUID()
    s.editor = afterSend(s.editor)
    s.pending = { id: sendId, text, revision: s.editor.revision }
    invalidate(s)
    try {
      await this.client.request('chat.send', {
        ...s.target,
        main: display === 'main',
        conversation: s.token,
        sendId,
        text,
        ...(edit.steerVersion !== undefined ? { steerVersion: edit.steerVersion } : {}),
      })
    } catch (error) {
      const unknown = error instanceof LostServerReply || (error instanceof Error && error.message === uncertainDelivery)
      if (s.pending?.id !== sendId && !s.unsent && this.states.get(edit.sessionId) === s) return
      if (s.pending?.id === sendId) recoverSend(s, unknown)
      if (unknown) throw new Error(uncertainDelivery)
      throw error
    } finally {
      this.changed(edit.sessionId)
    }
  }
}
