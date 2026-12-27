import type { QuickSettings } from '../shared/quick'
import { useLayoutEffect, useRef, useState } from 'react'
import type { DesktopSettings } from '../shared/desktop-api'
import type { Theme } from '../shared/types'
import { IconButton } from './icons'
import { loadPreference, savePreference } from './workspace'

export function Settings() {
  const dialog = useRef<HTMLDialogElement>(null)
  const [settings, setSettings] = useState<DesktopSettings>()
  const [saving, setSaving] = useState(false)
  const [quickError, setQuickError] = useState('')
  async function setQuick(input: QuickSettings) {
    setSaving(true)
    setQuickError('')
    try {
      const quick = await window.munni.settings.setQuick(input)
      setSettings(current => current && { ...current, quick })
    } catch (error) { setQuickError('빠른 세션 설정을 저장하지 못했어요. ' + (error as Error).message) }
    finally { setSaving(false) }
  }
  const [changingCodex, setChangingCodex] = useState(false)
  const [codexError, setCodexError] = useState('')
  async function setCodexEnabled(enabled: boolean) {
    setChangingCodex(true)
    setCodexError('')
    try {
      const codex = await window.munni.settings.setCodexEnabled(enabled)
      setSettings(current => current && { ...current, codex })
    } catch (error) {
      setCodexError('규칙을 변경하지 못했어요. ' + (error as Error).message)
    } finally { setChangingCodex(false) }
  }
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
  useLayoutEffect(() => window.munni.settings.onOpen(info => {
    setCodexError('')
    setQuickError('')
    setSettings(info)
  }), [])
  useLayoutEffect(() => {
    if (settings && !dialog.current?.open) dialog.current?.showModal()
  }, [settings])

  if (!settings) return null
  const { codex, quick } = settings
  return <dialog ref={dialog} className="settings-dialog" aria-labelledby="settings-title" onClose={() => setSettings(undefined)}>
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
    <section className="quick-setting">
      <h3>빠른 세션</h3>
      <label>새 세션 기본 에이전트
        <select disabled={saving} value={quick.agent}
          onChange={e => void setQuick({ ...quick, agent: e.target.value === 'claude' ? 'claude' : 'codex' })}>
          <option value="codex">Codex</option><option value="claude">Claude Code</option>
        </select>
      </label>
      <div role="group" aria-label="빠른 세션 창 위치">
        {(['bottom-left', 'bottom-center', 'bottom-right'] as const).map((position, i) =>
          <button type="button" key={position} disabled={saving} aria-pressed={quick.position === position}
            onClick={() => void setQuick({ ...quick, position })}>
            <span aria-hidden="true" />{['하단 왼쪽', '하단 중앙', '하단 오른쪽'][i]}
          </button>)}
      </div>
      {quickError && <p role="alert">{quickError}</p>}
    </section>
    <section className="notification-setting">
      <h3>터미널 알림</h3>
      {settings.notification && <p>{settings.notification}</p>}
      <div>
        <button type="button" className="quiet-button" disabled={testing} onClick={() => void testNotification('done')}>완료 알림 테스트</button>
        <button type="button" className="quiet-button" disabled={testing} onClick={() => void testNotification('waiting')}>승인 요청 테스트</button>
      </div>
      {result && <p role="status">{result}</p>}
    </section>
    <section className="codex-setting">
      <div>
        <h3 id="codex-title">Codex 연동</h3>
        <button type="button" role="switch" aria-checked={codex.enabled}
          aria-labelledby="codex-title" aria-describedby="codex-description"
          disabled={changingCodex || !!codex.error} onClick={() => void setCodexEnabled(!codex.enabled)} />
      </div>
      <p id="codex-description">모든 Codex 워크스페이스에서 munni 명령을 자동 허용합니다. 변경 후 실행 중인 Codex를 다시 시작해 주세요.</p>
      {codex.enabled && <p>끄면 munni-all.rules만 삭제돼요. 다른 규칙은 그대로 유지돼요.</p>}
      {(codex.error || codexError) && <p role="alert">{codex.error || codexError}</p>}
    </section>
    <details><summary>{settings.message}</summary><p>{settings.detail}</p></details>
  </dialog>
}
