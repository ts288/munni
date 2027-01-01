import { memo, useImperativeHandle, type Ref, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { SplitDirection, TerminalFrame, TerminalInput, TerminalMouse, TerminalSession, TextRun } from '../shared/types'
import { QuickChat } from './QuickChat'
import { Icon } from './icons'
import { cellHeight, cellWidth, terminalFontSize } from '../shared/terminal-metrics'
import { inputSurface, isInputBackground, terminalColor as color } from './terminal-colors'
import { showContextMenu } from './workspace'

interface Props {
  mapTerminal?: boolean
  discussionLink?: ReactNode
  quoteRef?: Ref<(text: string) => boolean>
  id: string
  modeRequest?: {terminal:boolean}
  tabId: string
  paneId: string
  session?: TerminalSession
  splitLabel?: string
  onSplit?: (direction: SplitDirection) => void
  connected: boolean
  active: boolean
  visible: boolean
  focusRequest?: number
  onFirstFrame?: () => void
  onFocused: (stamp: number) => void
  onSelect: () => void
  onClose?: () => void
  onBackground?: () => void
  report: (error: unknown) => void
}

const { clipboard, terminal: remote } = window.munni
const terminalStyle = {
  fontSize: terminalFontSize,
  '--cell-width': `${cellWidth}px`,
  '--cell-height': `${cellHeight}px`,
}

function modifiers(event: { shiftKey: boolean; ctrlKey: boolean; altKey: boolean }) {
  return +event.shiftKey | (+event.ctrlKey << 1) | (+event.altKey << 2)
}

function isLink(target: EventTarget): target is HTMLElement {
  return target instanceof HTMLElement && target.role === 'link'
}

function position(event: React.PointerEvent<HTMLDivElement>) {
  const rect = event.currentTarget.getBoundingClientRect()
  return { x: event.clientX - rect.left, y: event.clientY - rect.top, mods: modifiers(event) & ~1 }
}

// Preserve the DOM (including text selections) for rows that didn't change.
const Line = memo(function Line({ runs }: { runs: TextRun[] }) {
  const fill = isInputBackground(runs[0]?.bg) ? inputSurface : undefined
  return <div className="vt-line" style={{ backgroundColor: fill }}>
    {runs.map(({ text, width, fg, bg, flags, href }, i) =>
      <span key={i} role={href ? 'link' : undefined} title={href}
        tabIndex={href && href !== runs[i - 1]?.href ? 0 : undefined} style={{
        width: width * cellWidth, color: color(fg),
        backgroundColor: fill && isInputBackground(bg) ? undefined : color(bg, 'background'),
        fontWeight: flags & 1 ? 'bold' : undefined,
        fontStyle: flags & 2 ? 'italic' : undefined,
        opacity: flags & 4 ? 'var(--terminal-dim-opacity, .5)' : undefined,
        textDecorationLine: [(href || (flags & 0x700)) && 'underline', (flags & 64) && 'line-through',
          (flags & 128) && 'overline'].filter(Boolean).join(' '),
      }}>{text}</span>)}
  </div>
}, (prev, next) => prev.runs.length === next.runs.length && prev.runs.every((run, i) => {
  const b = next.runs[i]
  return run.text === b.text && run.width === b.width && run.fg === b.fg && run.bg === b.bg && run.flags === b.flags && run.href === b.href
}))

export function TerminalView({ mapTerminal, discussionLink, quoteRef, modeRequest, id, tabId, paneId, session, splitLabel, onSplit, active, visible, connected, focusRequest, onFirstFrame, onFocused, onSelect, onClose, onBackground, report }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const composing = useRef(false)
  const [frame, setFrame] = useState<TerminalFrame>()
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [copied, setCopied] = useState(0)
  const pressed = useRef<{ pointerId: number; input: TerminalMouse } | null>(null)
  const exists = !!session
  const running = session?.processStatus === 'running'
  const supportsChat = !!session && running && (session.agent === 'codex' || !!session.quick)
  const [mode, setMode] = useState<'terminal' | 'chat'> (session?.quick ? 'chat' : 'terminal')
  useLayoutEffect(() => {
    if (modeRequest) setMode(modeRequest.terminal ? 'terminal' : 'chat')
  },[modeRequest])
  // The map temporarily shows the PTY. Closing it restores the original mode and its draft.
  const chat = !mapTerminal && supportsChat && mode === 'chat'
  const [requested, requestVersion] = useState<string>()
  const [painted, setPainted] = useState<string>()
  const interactive = connected && ready && running && !chat
  const tracking = interactive && visible ? frame?.mouseTracking : undefined

  const [container] = useState(() => {
    const node = document.createElement('div')
    node.className = 'h-full'
    return node
  })
  const hadFocus = container.contains(document.activeElement) && document.hasFocus()
  useLayoutEffect(() => {
    const slot = document.getElementById(`pane-slot-${paneId}`)
    if (slot && container.parentNode !== slot) {
      slot.appendChild(container)
      if (hadFocus && active && visible && ready && !chat) input.current?.focus()
    }
  })
  useLayoutEffect(() => () => container.remove(), [container])

  useEffect(() => {
    setReady(false)
    setError('')
    if (!connected || !exists) return
    let disposed = false
    void remote.attach(id).then(() => {
      if (!disposed) setReady(true)
    }).catch(error => { if (!disposed) setError(String(error)) })
    return () => {
      disposed = true
      void remote.detach(id).catch(() => {})
    }
  }, [id, connected, exists, attempt])

  useEffect(() => {
    if (!ready || !visible || !connected) return
    const element = host.current!
    let disposed = false
    let pending = false
    let dirty = false
    let raf = 0
    let cols = 0
    let rows = 0
    const fail = (error: unknown) => {
      if (!disposed) setError(String(error))
    }
    // Pull at most one frame per paint. Hidden tabs still parse all PTY output.
    function requestFrame() {
      dirty = true
      if (disposed || pending || raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        dirty = false
        pending = true
        void remote.frame(id).then(next => {
          if (!disposed) { setFrame(next); setPainted(requested) }
        }).catch(fail).finally(() => {
          pending = false
          if (dirty) requestFrame()
        })
      })
    }
    const unsubscribe = remote.onDirty(id, requestFrame)
    const resize = () => {
      if (!element.clientWidth || !element.clientHeight || !running) return
      const w = Math.max(2, Math.floor(element.clientWidth / cellWidth))
      const h = Math.max(1, Math.floor(element.clientHeight / cellHeight))
      if (cols === w && rows === h) return
      cols = w
      rows = h
      void remote.resize(id, cols, rows, cellWidth, cellHeight).catch(fail)
    }
    const observer = new ResizeObserver(resize)
    observer.observe(element)
    resize()
    requestFrame()
    let remainder = 0
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      if (!event.deltaY) return
      const scale = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? Math.max(rows, 1)
        : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 1 : 1 / cellHeight
      if (remainder * event.deltaY < 0) remainder = 0
      remainder += event.deltaY * scale
      const delta = Math.trunc(remainder)
      remainder -= delta
      if (!delta) return
      const rect = element.getBoundingClientRect()
      void remote.input(id, {
        kind: 'wheel', delta, x: event.clientX - rect.left, y: event.clientY - rect.top,
        mods: running ? modifiers(event) : 1,
      }).catch(fail)
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => {
      disposed = true
      unsubscribe()
      element.removeEventListener('wheel', wheel)
      observer.disconnect()
      if (cols && rows) void remote.resize(id, 0, 0, 0, 0).catch(() => {})
      cancelAnimationFrame(raf)
    }
  }, [id, visible, ready, running, connected, requested, chat])

  useEffect(() => {
    if (focusRequest !== undefined && active && visible && ready && chat) {
      onFocused(focusRequest)
    } else if (focusRequest !== undefined && active && visible && ready) {
      if (focusRequest !== 0 || document.activeElement === document.body) input.current?.focus()
      onFocused(focusRequest)
    }
  }, [active, visible, ready, chat, focusRequest, onFocused])

  useEffect(() => {
    if (visible && active && ((ready && frame) || error)) onFirstFrame?.()
  }, [visible, active, ready, !!frame, error, onFirstFrame])

  const send = useCallback((event: TerminalInput) => {
    if (!interactive) return
    void remote.input(id, event).catch(error => setError(String(error)))
  }, [id, interactive])

  // Keep secondary clicks local so opening the pane menu never clicks in the PTY.
  function pointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (!tracking || event.pointerType !== 'mouse' || pressed.current) return
    const button = event.button
    if (button !== 0 && button !== 1) return
    if (button === 0 && event.ctrlKey && navigator.platform.startsWith('Mac')) return
    if (event.shiftKey) {
      // Start selection at the pointer. Clearing ranges while the textarea
      // is focused would also remove the caret macOS needs for composition.
      const field = input.current
      if (button === 0 && field && document.activeElement === field) {
        field.blur()
        window.getSelection()?.removeAllRanges()
      }
      return
    }
    if (button === 0 && isLink(event.target)) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    // Focus clears a prior drag selection and preserves an existing IME caret.
    input.current?.focus()
    const data: TerminalMouse = { kind: 'mouse', action: 'press', button, ...position(event) }
    pressed.current = { pointerId: event.pointerId, input: data }
    send(data)
  }

  function pointerMove(event: React.PointerEvent<HTMLDivElement>) {
    if (!tracking || event.pointerType !== 'mouse') return
    const drag = pressed.current
    if (drag) {
      if (drag.pointerId !== event.pointerId || tracking === 'click') return
      drag.input = { ...drag.input, action: 'move', ...position(event) }
      send(drag.input)
    } else if (tracking === 'motion' && !event.buttons && !event.shiftKey) {
      send({ kind: 'mouse', action: 'move', button: -1, ...position(event) })
    }
  }

  const release = useCallback((event?: React.PointerEvent<HTMLDivElement>) => {
    const drag = pressed.current
    if (!drag || (event && event.pointerId !== drag.pointerId)) return
    pressed.current = null
    send({ ...drag.input, ...(event?.type === 'pointerup' ? position(event) : {}), action: 'release' })
  }, [send])

  useLayoutEffect(() => {
    if (!tracking) return
    const cancel = () => release()
    window.addEventListener('blur', cancel)
    return () => {
      window.removeEventListener('blur', cancel)
      cancel()
    }
  }, [!!tracking, release])

  useEffect(() => {
    if (!copied) return
    const timeout = window.setTimeout(() => setCopied(0), 1600)
    return () => window.clearTimeout(timeout)
  }, [copied])

  function copy() {
    const selection = window.getSelection()
    if (!selection || !host.current?.contains(selection.anchorNode) || selection.isCollapsed) return
    const text = selection.toString().replace(/[ \t]+$/gm, '')
    if (text) void clipboard.copy(text).then(() => setCopied(n => n + 1)).catch(report)
  }

  useImperativeHandle(quoteRef, () => (text: string) => {
    if (!visible || !active || !running || !connected) return false
    if (!mapTerminal || !supportsChat) return false
    if (!interactive || composing.current) return false
    paste(text)
    return true
  })

  function paste(text: string) {
    if (text) send({ kind: 'key', code: 'Paste', text, mods: 0 })
    input.current?.focus()
  }

  useEffect(() => {
    if (!visible) menu.current?.hidePopover()
  }, [visible])

  function openLink(target: EventTarget) {
    if (!isLink(target)) return false
    void remote.openLink(id, target.title).catch(report)
    return true
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.key === 'Enter' && openLink(event.target)) {
      event.preventDefault()
      return
    }
    if (event.key === 'Escape' && menu.current?.matches(':popover-open')) {
      event.preventDefault()
      menu.current.hidePopover()
      return
    }
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) return
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229 || event.key === 'Dead') return
    if (onBackground && event.key === 'Enter' && (navigator.platform.startsWith('Mac') ? event.metaKey : event.ctrlKey)
        && !event.altKey && !event.shiftKey) {
      event.preventDefault()
      if (interactive && !event.repeat) {
        void remote.input(id, { kind: 'key', code: 'Enter', text: '', mods: 0 })
          .then(onBackground).catch(error => setError(String(error)))
      }
      return
    }
    const name = event.key.toLowerCase()
    if (event.metaKey || (event.ctrlKey && event.shiftKey)) {
      if (name === 'c' || name === 'v') {
        event.preventDefault()
        if (name === 'c') copy()
        else void clipboard.read().then(paste).catch(error => setError(String(error)))
        return
      }
      if (event.metaKey) return
    }
    if (!interactive || ['Control', 'Alt', 'Shift', 'CapsLock', 'Process', 'Unidentified'].includes(event.key)) return
    event.preventDefault()
    const text = [...event.key].length === 1 ? event.key : ''
    send({ kind: 'key', code: event.code, text, mods: modifiers(event) })
  }

  // IME can finish with an input event or only compositionend. Drain the text once.
  function commitText(element: HTMLTextAreaElement) {
    if (element.value) send({ kind: 'key', code: 'Text', text: element.value, mods: 0 })
    element.value = ''
  }

  function finishComposition(element: HTMLTextAreaElement) {
    if (!composing.current) return
    composing.current = false
    element.classList.remove('composing')
    queueMicrotask(() => {
      if (composing.current || !element.isConnected) return
      commitText(element)
      send({ kind: 'composition', active: false })
    })
  }

  const cursor = { left: Math.max(0, frame?.x ?? 0) * cellWidth, top: Math.max(0, frame?.y ?? 0) * cellHeight }
  const composingBackground = frame && isInputBackground(frame.lines[frame.y]?.[0]?.bg) ? inputSurface : undefined
  return createPortal(<section className={`terminal-pane ${active && visible ? 'is-active' : ''}`}
    data-pane-id={paneId} aria-label={session?.name ?? 'Terminal pane'} onPointerDown={onSelect}>
    {splitLabel && <div className="split-label" title={splitLabel} onClick={() => input.current?.focus()}>{splitLabel}</div>}
    {connected && session?.processStatus === 'exited' &&
      <span className="pane-status">Exited{session.exitCode === null ? '' : ` · ${session.exitCode}`}</span>}
    <div className="pane-actions" ref={menu} popover="auto" onMouseDown={event => event.preventDefault()}
      onClick={() => menu.current?.hidePopover()}>
      <button type="button" onClick={copy} disabled={!ready}>Copy selection</button>
      <button type="button" onClick={() => void clipboard.read().then(paste).catch(error => setError(String(error)))}
        disabled={!interactive}>Paste</button>
      {onSplit && <>
        <hr />
        <button type="button" onClick={() => onSplit('right')} disabled={!connected}>Split Right</button>
        <button type="button" onClick={() => onSplit('down')} disabled={!connected}>Split Down</button>
      </>}
      {onClose && <>
        <hr />
        <button type="button" className="delete-item" onClick={onClose} disabled={!connected}>End session</button>
      </>}
    </div>
    {supportsChat && !mapTerminal && <div className="chat-modes" role="group" aria-label="대화 보기">
      <button aria-pressed={!chat} onClick={() => { setMode('terminal'); requestAnimationFrame(() => input.current?.focus()) }}>터미널</button>
      <button aria-pressed={chat} onClick={() => setMode('chat')}>채팅</button>
    </div>}
    {supportsChat && visible && connected && <QuickChat discussionLink={discussionLink} session={session} tabId={tabId} focus={focusRequest ?? 0}
      reveal={() => setMode('terminal')} active={active} terminal={!chat} refreshFrame={requestVersion}
      frame={{ version:painted, bottom:!!frame && frame.offset + frame.lines.length >= frame.total }} />}
    <div className="terminal-body" hidden={chat} inert={chat} onContextMenu={event => showContextMenu(event, menu.current!)}>
      <div className="terminal-surface" ref={host} style={{ ...terminalStyle, backgroundColor: frame && color(frame.background, 'background') }}
        onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={release}
        onPointerCancel={release} onLostPointerCapture={release}
        onClick={event => {
          if (event.button === 0 && window.getSelection()?.isCollapsed) openLink(event.target)
        }}
        onKeyDown={onKeyDown} onMouseUp={event => {
          if (event.button !== 0) return
          if (window.getSelection()?.isCollapsed) input.current?.focus()
          else copy()
        }}
        onPaste={event => { event.preventDefault(); paste(event.clipboardData.getData('text/plain')) }}>
        {frame?.lines.map((runs, i) => <Line key={i} runs={runs} />)}
        {frame?.cursor && interactive && <div className="vt-cursor" style={cursor} />}
        <textarea ref={input} className="vt-input" style={{ ...cursor, backgroundColor: composingBackground }} readOnly={!interactive}
          onFocus={() => { if (visible && !active) onSelect() }}
          aria-label="Terminal input" autoCapitalize="off" autoComplete="off" spellCheck={false}
          onCompositionStart={event => {
            composing.current = true
            send({ kind: 'composition', active: true })
            event.currentTarget.classList.add('composing')
          }}
          onInput={event => {
            const { isComposing, inputType } = event.nativeEvent as InputEvent
            if (isComposing) return
            const element = event.currentTarget
            if (!composing.current) return commitText(element)
            // Chromium can erase the last Hangul jamo without firing compositionend.
            if (inputType === 'deleteContentBackward' && !element.value) finishComposition(element)
          }}
          onCompositionEnd={event => finishComposition(event.currentTarget)} />
        {frame && frame.total > frame.lines.length && frame.offset + frame.lines.length < frame.total &&
          <div className="vt-scroll" style={{ top: `${100 * frame.offset / frame.total}%`, height: `${100 * frame.lines.length / frame.total}%` }} />}
      </div>
      {!!copied && visible && <div className="terminal-copy-toast" role="status">
        <Icon name="check" />복사했어요
      </div>}
      {connected && (!ready || error) && <div className="terminal-message">
        <span role={error ? 'alert' : undefined}>{error || (exists ? 'Attaching to terminal…' : 'Session unavailable')}</span>
        {error && exists && <button type="button" className="quiet-button" onClick={() => setAttempt(value => value + 1)}>Retry</button>}
      </div>}
    </div>
  </section>, container)
}
