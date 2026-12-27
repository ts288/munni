import type { TerminalInput, TerminalOutput } from '../shared/types'
import { Screen } from '../runtime/screen'
import { cellHeight, cellWidth } from '../shared/terminal-metrics'
import type { ServerClient } from './server-client'
import { shellDirectory } from './git'
import { localDocument, terminalLinks } from './terminal-links'

export type Display = 'main' | 'quick'
type Size = [number, number, number, number]

interface View {
  displays: Set<Display>
  sizes: Map<Display, Size>
  attaching?: Promise<void>
  composing?: Display
  screen: Screen
  sequence?: number
  queued: TerminalOutput[]
  writing?: Promise<void>
  dirty: boolean
  links?: ReturnType<typeof terminalLinks>
  error?: Error
}

export class Screens {
  private readonly views = new Map<string, View>()
  private focused: Display = 'main'

  constructor(private readonly client: ServerClient, private readonly notify: (id: string) => void) {}

  private get(id: string) {
    const view = this.views.get(id)
    if (!view) throw new Error('Terminal is not attached')
    if (view.error) throw view.error
    return view
  }

  private invalidate(id: string, view: View) {
    if (!view.dirty) {
      view.dirty = true
      this.notify(id)
    }
  }

  private async send(sessionId: string, text: string) {
    // Keep each JSON frame under the socket limit without splitting UTF-16 pairs.
    for (let start = 0; start < text.length;) {
      let end = Math.min(text.length, start + 65536)
      const last = text.charCodeAt(end - 1)
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--
      await this.client.request('session.write', { sessionId, data: text.slice(start, end) })
      start = end
    }
  }

  output(output: TerminalOutput) {
    const { sessionId, sequence, data } = output
    const view = this.views.get(sessionId)
    if (!view || view.error) return
    if (view.sequence === undefined) {
      // A socket chunk can contain both the attach response and live events.
      view.queued.push(output)
      return
    }
    if (sequence <= view.sequence) return
    view.sequence = sequence
    try {
      // Only the server answers terminal queries, even when multiple views are attached.
      view.screen.write(data)
    } catch (error) {
      view.error = error as Error
    }
    this.invalidate(sessionId, view)
  }

  // Both windows render the same VT. Share the replay, output sequence and
  // input queue, and release the server subscription only on the last detach.
  async attach(sessionId: string, display: Display = 'main') {
    if (typeof sessionId !== 'string') throw new Error('Invalid session ID')
    const current = this.views.get(sessionId)
    if (current && !current.error) {
      current.displays.add(display)
      return current.attaching
    }
    current?.screen.dispose()
    const screen = new Screen()
    const view: View = { screen, queued: [], dirty: false,
      displays: new Set([display]), sizes: new Map() }
    this.views.set(sessionId, view)
    view.attaching = this.replay(sessionId, view)
    return view.attaching
  }

  private async replay(sessionId: string, view: View) {
    const { screen } = view
    try {
      const snapshot = await this.client.request('session.attach', { sessionId })
      if (this.views.get(sessionId) !== view) return
      const sizes = snapshot.historySizes ?? [{ offset: 0, cols: snapshot.cols, rows: snapshot.rows }]
      // Ignore terminal replies during replay. Only live queries should reach the PTY.
      for (const [i, size] of sizes.entries()) {
        screen.resize(size.cols, size.rows, cellWidth, cellHeight)
        screen.write(snapshot.history.slice(size.offset, sizes[i + 1]?.offset))
      }
      screen.resize(snapshot.cols, snapshot.rows, cellWidth, cellHeight)
      view.sequence = snapshot.sequence
      for (const event of view.queued) this.output(event)
      view.queued.length = 0
    } catch (error) {
      if (this.views.get(sessionId) === view) this.release(sessionId, view)
      throw error
    }
  }

  frame(id: string) {
    const view = this.get(id)
    view.dirty = false
    const frame = view.screen.frame()
    view.links = terminalLinks(frame)
    return frame
  }

  async link(id: string, href: string) {
    // IPC can only select a target from this terminal's last rendered frame.
    const link = this.get(id).links?.get(href)
    if (!link) throw new Error('This terminal link is no longer visible.')
    if ('url' in link) return link
    const file = await localDocument(link.file, async () => {
      const session = (await this.client.request('session.list', undefined)).find(item => item.id === id)
      if (!session) throw new Error('Terminal session unavailable.')
      if (session.agentCwd) return session.agentCwd
      const cwd = session.processStatus === 'running' ? await shellDirectory(session) : undefined
      return cwd ?? session.initialCwd
    })
    return { file }
  }

  focus(display: Display) {
    this.focused = display
    for (const [id, view] of this.views) {
      const size = view.sizes.get(display)
      if (size && view.sizes.size > 1 && !view.error) {
        void this.applySize(id, view, size).catch(error => console.warn('Could not resize terminal', error))
      }
    }
  }

  resize(sessionId: string, cols: number, rows: number, width: number, height: number, display: Display = 'main') {
    if (![cols, rows, width, height].every(Number.isSafeInteger)) throw new Error('Invalid terminal size')
    const view = this.views.get(sessionId)
    if (!view?.displays.has(display)) return
    // A hidden tab no longer participates in choosing the shared PTY size.
    if (!cols && !rows) return this.forgetSize(sessionId, view, display)
    const size: Size = [cols, rows, width, height]
    view.sizes.set(display, size)
    if (display === this.focused || !view.sizes.has(this.focused)) return this.applySize(sessionId, view, size)
  }

  private forgetSize(id: string, view: View, display: Display) {
    if (!view.sizes.delete(display) || this.focused !== display || view.error) return
    const other = view.sizes.values().next().value
    if (other) return this.applySize(id, view, other)
  }

  private applySize(sessionId: string, view: View, [cols, rows, width, height]: Size) {
    view.screen.resize(cols, rows, width, height)
    this.invalidate(sessionId, view)
    return this.client.request('session.resize', { sessionId, cols, rows, width, height })
  }

  input(id: string, input: TerminalInput, display: Display = 'main') {
    const view = this.get(id)
    if (!view.displays.has(display)) throw new Error('Terminal is not attached')
    if (input?.kind === 'composition') {
      if (!input.active && view.composing && view.composing !== display) return Promise.resolve()
      view.composing = input.active ? display : undefined
      // Older servers have no automatic inbox wakes to suppress.
      return this.client.request('session.composition', { sessionId: id, active: input.active }).catch(error => {
        if (error.message !== 'Unknown terminal server method') throw error
      })
    }
    if (!input || !Number.isInteger(input.mods) || input.mods < 0 || input.mods > 7) throw new Error('Invalid modifiers')
    let data: string
    if (input.kind === 'mouse') {
      const { action, button, x, y, mods } = input
      if (!['press', 'release', 'move'].includes(action) || !Number.isInteger(button) ||
          button < (action === 'move' ? -1 : 0) || button > 2 || ![x, y].every(Number.isFinite)) {
        throw new Error('Invalid mouse input')
      }
      data = view.screen.pointer(action, button, x, y, mods)
    } else if (input.kind === 'wheel') {
      const { delta, x, y, mods } = input
      if (!Number.isInteger(delta) || Math.abs(delta) > 100000 || ![x, y].every(Number.isFinite)) {
        throw new Error('Invalid wheel input')
      }
      data = view.screen.wheel(delta, x, y, mods)
    } else if (input.kind === 'key') {
      const { code, text, mods } = input
      if (typeof code !== 'string' || typeof text !== 'string' ||
        (code !== 'Text' && code !== 'Paste' && text.length > 32)) throw new Error('Invalid key input')
      data = view.screen.input(code, text, mods)
    } else throw new Error('Invalid terminal input kind')
    // Pointer reports do not change the viewport. PTY output will invalidate it.
    if (input.kind !== 'mouse') this.invalidate(id, view)
    // Serialize each session independently so a later key cannot split a paste.
    if (!data) return Promise.resolve()
    const write = () => {
      if (this.views.get(id) !== view) throw new Error('Terminal is not attached')
      return this.send(id, data)
    }
    const writing = view.writing ? view.writing.then(write) : write()
    view.writing = writing
    return writing.finally(() => {
      if (view.writing === writing) view.writing = undefined
    })
  }

  detach(sessionId: string, display: Display = 'main') {
    const view = this.views.get(sessionId)
    if (!view?.displays.has(display)) return
    if (view.composing === display && view.displays.size > 1 && !view.error) {
      void this.input(sessionId, { kind: 'composition', active: false }, display).catch(() => {})
    }
    view.displays.delete(display)
    if (view.displays.size) {
      void this.forgetSize(sessionId, view, display)?.catch(() => {})
      return
    }
    this.release(sessionId, view)
  }

  private release(sessionId: string, view: View) {
    this.views.delete(sessionId)
    view.screen.dispose()
    void this.client.request('session.detach', { sessionId }).catch(() => {})
  }

  clear(display?: Display) {
    for (const [id, view] of this.views) {
      if (display) this.detach(id, display)
      else this.release(id, view)
    }
  }
}
