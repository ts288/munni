import { useLayoutEffect, useRef, useState } from 'react'
import type { ServerSettings, Theme } from '../shared/types'
import { IconButton } from './icons'
import { loadPreference, savePreference } from './workspace'

export function Settings() {
  const dialog = useRef<HTMLDialogElement>(null)
  const [server, setServer] = useState<ServerSettings>()
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState('')
  async function testNotification(kind: 'done' | 'waiting') {
    setTesting(true)
    setResult('알림을 확인하고 있어요…')
    try { setResult(await window.munni.settings.testNotification(kind)) }
    catch (error) { setResult(String(error)) }
    finally { setTesting(false) }
  }
  const [theme, setTheme] = useState<Theme>(() => loadPreference<string>('theme', 'dark') === 'light' ? 'light' : 'dark')
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme
    savePreference('theme', theme)
    void window.munni.settings.setTheme(theme).catch(console.error)
  }, [theme])
  useLayoutEffect(() => window.munni.settings.onOpen(setServer), [])
  useLayoutEffect(() => {
    if (server && !dialog.current?.open) dialog.current?.showModal()
  }, [server])

  if (!server) return null
  return <dialog ref={dialog} className="settings-dialog" aria-labelledby="settings-title" onClose={() => setServer(undefined)}>
    <header>
      <h2 id="settings-title">Settings</h2>
      <IconButton icon="close" label="Close settings" onClick={() => dialog.current?.close()} />
    </header>
    <div className="theme-setting">
      <h3>Appearance</h3>
      <div role="group" aria-label="Theme">
        {(['light', 'dark'] as const).map(value => <button type="button" key={value}
          aria-pressed={theme === value} onClick={() => setTheme(value)}>
          <span className={'theme-sample ' + value} aria-hidden="true" />
          {value === 'light' ? 'Light' : 'Dark'}
        </button>)}
      </div>
    </div>
    <section className="notification-setting">
      <h3>터미널 알림</h3>
      {server.notification && <p>{server.notification}</p>}
      <div>
        <button type="button" className="quiet-button" disabled={testing} onClick={() => void testNotification('done')}>완료 알림 테스트</button>
        <button type="button" className="quiet-button" disabled={testing} onClick={() => void testNotification('waiting')}>승인 요청 테스트</button>
      </div>
      {result && <p role="status">{result}</p>}
    </section>
    <details><summary>{server.message}</summary><p>{server.detail}</p></details>
  </dialog>
}
