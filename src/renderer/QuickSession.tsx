import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { LayoutSnapshot } from '../shared/types'
import { Icon, IconButton } from './icons'
import { QuickChat } from './QuickChat'
import { useConnection, useLayoutSync, useTerminalSeen } from './useLayoutSync'
import { loadPreference, loadSelection, quickSession, savePreference } from './workspace'

const { quick, server } = window.munni
const mac = navigator.platform.startsWith('Mac')
const cmd = mac ? '⌘' : 'Ctrl+'
const hide = () => window.close()
const noop = () => {}

function workbenchTarget() {
  const { tabId } = loadSelection()
  return { tabId, paneId: loadPreference<string>('quickPane.' + tabId, '') }
}

function WorkspaceList({ snapshot: { tabs, sessions }, selected, busy, create, reveal }: {
  snapshot: LayoutSnapshot; selected: string; busy: boolean; create: (id: string) => void; reveal: () => void
}) {
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = list.current
    if (el && !busy && !el.contains(document.activeElement)) {
      (el.querySelector<HTMLButtonElement>('button[aria-current]') ?? el.querySelector('button'))?.focus()
    }
  }, [selected, busy, tabs.length])

  return <section className="quick-picker">
    <h1>새 세션을 열 워크스페이스</h1>
    <div ref={list} onKeyDown={event => {
      if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return
      event.preventDefault()
      const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
      const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
      buttons[(current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
    }}>
      {tabs.map(tab => {
        const cwd = sessions.find(s => s.id === tab.primarySessionId)?.initialCwd
        return <button type="button" key={tab.id} disabled={busy} aria-current={tab.id === selected || undefined}
          onClick={() => create(tab.id)}>
          <Icon name="folder" size={18} /><span>{tab.name}{cwd && <small title={cwd}>{cwd}</small>}</span>
          {tab.id === selected && <small>현재</small>}<kbd>↵</kbd>
        </button>
      })}
      {!tabs.length && <button type="button" onClick={reveal}><Icon name="add" />본창에서 워크스페이스 열기</button>}
    </div>
  </section>
}

export function QuickSession() {
  const [snapshot, setSnapshot] = useState<LayoutSnapshot>()
  const [target, setTarget] = useState(workbenchTarget)
  const [picking, setPicking] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [focus, setFocus] = useState(1)
  const creating = useRef(false)
  const version = useRef(0)
  const reset = useCallback(() => setSnapshot(undefined), [])
  const report = useCallback((reason: unknown) => {
    const message = reason instanceof Error ? reason.message : String(reason)
    setError(message.includes('Unknown terminal server method') ?
      '빠른 대화에는 새 터미널 서버가 필요해요. 진행 중인 작업을 저장한 뒤 설정에서 업데이트 방법을 확인해 주세요.' : message)
  }, [])
  const [connection, setConnection] = useConnection(reset, report)
  const connected = connection.status === 'connected'
  // Workbench focus events must never redirect a half-written quick prompt.
  const { snapshotFailed, refresh } = useLayoutSync(connected, version, setSnapshot, noop, report)
  const tab = snapshot?.tabs.find(t => t.id === target.tabId)
  const session = snapshot && quickSession(snapshot, target)
  const showChat = !!session?.quick && !picking
  useTerminalSeen(session, connected && showChat, report)

  useLayoutEffect(() => {
    function theme() {
      document.documentElement.dataset.theme = loadPreference('theme', 'dark')
    }
    theme()
    window.addEventListener('storage', theme)
    return () => window.removeEventListener('storage', theme)
  }, [])
  useEffect(() => quick.onOpen(() => {
    if (creating.current) return
    setTarget(workbenchTarget())
    setPicking(false)
    setFocus(n => n + 1)
  }), [])
  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return
      if (event.key === 'Escape') {
        if (document.querySelector('.chat-ghost')) return
        event.preventDefault()
        event.stopPropagation()
        if (!creating.current) hide()
      } else if ((mac ? event.metaKey : event.ctrlKey) && event.code === 'KeyN' && !event.altKey && !event.shiftKey) {
        event.preventDefault()
        event.stopPropagation()
        if (!creating.current) setPicking(true)
      }
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [])

  async function create(tabId: string) {
    if (creating.current || !connected) return
    creating.current = true
    setBusy(true)
    setError('')
    try {
      const pane = await quick.create(tabId)
      if (!savePreference('quickPane.' + tabId, pane.paneId)) setError('마지막 세션을 저장하지 못했어요.')
      setTarget({ tabId, paneId: pane.paneId })
      setPicking(false)
      setFocus(n => n + 1)
      version.current++
      refresh()
    } catch (reason) { report(reason) }
    finally {
      creating.current = false
      setBusy(false)
    }
  }

  function reveal(terminal = false) {
    void quick.reveal(session?.paneId, terminal).then(hide).catch(report)
  }
  return <main className="quick-session">
    <header>
      <IconButton icon="close" label="창 숨기기 · Esc" onClick={hide} disabled={busy} />
      <strong>{showChat ? tab?.name : '빠른 세션'}</strong>
      <div>
        <IconButton icon="expand" label="본창에서 열기" onClick={() => reveal()} disabled={busy} />
        {showChat && <IconButton icon="compose" label={'새 세션 · ' + cmd + 'N'} onClick={() => setPicking(true)} />}
      </div>
    </header>
    {(error || connection.error) && <div className="error-banner" role="alert">
      <span>{error || connection.error}</span>
      <IconButton icon="close" label="오류 닫기" onClick={() => {
        setConnection(current => ({ ...current, error: undefined }))
        setError('')
      }} />
    </div>}
    {!connected || !snapshot || snapshotFailed ? <div className="workspace-empty">
      {snapshotFailed || connection.status === 'disconnected'
        ? <button className="quiet-button" onClick={() => {
            setError('')
            if (connected) refresh()
            else void server.reconnect().catch(report)
          }}>다시 연결</button> : '워크스페이스를 불러오는 중…'}
    </div> : showChat ?
      <QuickChat key={session.id} session={session} tabId={target.tabId} focus={focus} reveal={() => reveal(true)} /> :
      <WorkspaceList snapshot={snapshot} selected={target.tabId} busy={busy} create={create} reveal={reveal} />}
  </main>
}
