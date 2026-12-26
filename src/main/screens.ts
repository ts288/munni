import type { TerminalInput, TerminalOutput } from '../shared/types'
import { Screen } from '../runtime/screen'
import { cellHeight, cellWidth } from '../shared/terminal-metrics'
import type { ServerClient } from './server-client'
import { shellDirectory } from './git'
import { localDocument, terminalLinks } from './terminal-links'

interface View {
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

  async attach(sessionId: string) {
    if (typeof sessionId !== 'string') throw new Error('Invalid session ID')
    this.views.get(sessionId)?.screen.dispose()
    const screen = new Screen()
    const view: View = { screen, queued: [], dirty: false }
    this.views.set(sessionId, view)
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
      if (this.views.get(sessionId) === view) this.detach(sessionId)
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

  resize(sessionId: string, cols: number, rows: number, width: number, height: number) {
    if (![cols, rows, width, height].every(Number.isSafeInteger)) throw new Error('Invalid terminal size')
    const view = this.get(sessionId)
    view.screen.resize(cols, rows, width, height)
    this.invalidate(sessionId, view)
    return this.client.request('session.resize', { sessionId, cols, rows, width, height })
  }

  input(id: string, input: TerminalInput) {
    const view = this.get(id)
    if (input?.kind === 'composition') {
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

  detach(sessionId: string) {
    const view = this.views.get(sessionId)
    if (!view) return
    this.views.delete(sessionId)
    view.screen.dispose()
    void this.client.request('session.detach', { sessionId }).catch(() => {})
  }

  clear() {
    for (const id of this.views.keys()) this.detach(id)
  }
}
