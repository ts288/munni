import type { QuickSettings } from '../shared/quick'
import { useLayoutEffect, useRef, useState } from 'react'
import type { DesktopSettings } from '../shared/desktop-api'
import type { Theme } from '../shared/types'
import { Icon, IconButton } from './icons'
import { loadPreference, savePreference } from './workspace'

const sections = [
  { id: 'theme', label: '외관', icon: 'appearance' },
  { id: 'quick', label: '빠른 세션', icon: 'quick' },
  { id: 'notification', label: '터미널 알림', icon: 'bell' },
  { id: 'codex', label: 'Codex 연동', icon: 'code' },
  { id: 'server', label: '터미널 서버', icon: 'server' },
] as const

export function Settings() {
  const dialog = useRef<HTMLDialogElement>(null)
  const [active, setActive] = useState(0)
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
  const section = sections[active]

  return <dialog ref={dialog} className="settings-dialog" aria-labelledby="settings-title" onClose={() => {
    setSettings(undefined)
    setActive(0)
  }}>
    <div className="settings-sidebar">
      <h2 id="settings-title">설정</h2>
      <div role="tablist" aria-labelledby="settings-title" aria-orientation="vertical" onKeyDown={event => {
        const direction = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
        if (!direction) return
        event.preventDefault()
        const next = (active + direction + sections.length) % sections.length
        event.currentTarget.querySelectorAll('button')[next].focus()
        setActive(next)
      }}>
        {sections.map(({ id, label, icon }, index) =>
          <button type="button" role="tab" id={'settings-' + id} key={id} aria-controls="settings-panel"
            tabIndex={index === active ? 0 : -1} aria-selected={index === active} onClick={() => setActive(index)}>
            <Icon name={icon} size={17} />{label}
          </button>)}
      </div>
    </div>
    <h3>{section.label}</h3>
    <div key={section.id} id="settings-panel" role="tabpanel" aria-labelledby={'settings-' + section.id}
      tabIndex={section.id === 'server' ? 0 : undefined}>
      {section.id === 'theme' && <section className="theme-setting">
        <h4 id="theme-label">테마</h4>
        <p>앱과 열려 있는 모든 터미널에 함께 적용됩니다.</p>
        <div role="group" aria-labelledby="theme-label">
          {(['light', 'dark'] as const).map(value => <button type="button" key={value}
            aria-pressed={theme === value} onClick={() => setTheme(value)}>
            <span className={'theme-sample ' + value} aria-hidden="true"><Icon name="terminal" size={20} /></span>
            {value === 'light' ? 'Light' : 'Dark'}
            {theme === value && <Icon name="check" size={16} />}
          </button>)}
        </div>
      </section>}
      {section.id === 'quick' && <section className="quick-setting">
        <label>새 세션 기본 에이전트
          <select disabled={saving} value={quick.agent}
            onChange={e => void setQuick({ ...quick, agent: e.target.value === 'claude' ? 'claude' : 'codex' })}>
            <option value="codex">Codex</option><option value="claude">Claude Code</option>
          </select>
        </label>
        <h4 id="quick-position">창 위치</h4>
        <div role="group" aria-labelledby="quick-position">
          {(['bottom-left', 'bottom-center', 'bottom-right'] as const).map((position, i) =>
            <button type="button" key={position} disabled={saving} aria-pressed={quick.position === position}
              onClick={() => void setQuick({ ...quick, position })}>
              <span aria-hidden="true" />{['하단 왼쪽', '하단 중앙', '하단 오른쪽'][i]}
            </button>)}
        </div>
        <label>답변 확인 후 이탈할 때 입력 예측
          <input type="checkbox" aria-describedby="prediction-detail" disabled={saving} checked={!!quick.prediction}
            onChange={e => void setQuick({ ...quick, prediction: e.target.checked })} />
        </label>
        <p id="prediction-detail">Codex가 확인한 턴까지의 대화를 임시로 분기해 다음 입력을 제안합니다. 계획 작성 중에는 복귀 요약도 함께 생성합니다. 모델 사용량이 발생합니다.</p>
        <label>미전송 채팅 초안으로 이어쓰기
          <input type="checkbox" disabled={saving || !quick.prediction} checked={!!quick.shareDraft}
            onChange={e => void setQuick({ ...quick, shareDraft: e.target.checked })} />
        </label>
        {quickError && <p role="alert">{quickError}</p>}
      </section>}
      {section.id === 'notification' && <section className="notification-setting">
        <h4>최근 알림</h4>
        {settings.notification && <p>{settings.notification}</p>}
        <div>
          <button type="button" className="quiet-button" disabled={testing} onClick={() => void testNotification('done')}>완료 알림 테스트</button>
          <button type="button" className="quiet-button" disabled={testing} onClick={() => void testNotification('waiting')}>승인 요청 테스트</button>
        </div>
        {result && <p role="status">{result}</p>}
      </section>}
      {section.id === 'codex' && <section className="codex-setting">
        <div>
          <h4 id="codex-title">munni 명령 자동 허용</h4>
          <button type="button" role="switch" aria-checked={codex.enabled}
            aria-labelledby="codex-title" aria-describedby="codex-description"
            disabled={changingCodex || !!codex.error} onClick={() => void setCodexEnabled(!codex.enabled)} />
        </div>
        <p id="codex-description">모든 Codex 워크스페이스에서 munni 명령을 자동 허용합니다. 변경 후 실행 중인 Codex를 다시 시작해 주세요.</p>
        {codex.enabled && <p>끄면 munni-all.rules만 삭제돼요. 다른 규칙은 그대로 유지돼요.</p>}
        {(codex.error || codexError) && <p role="alert">{codex.error || codexError}</p>}
      </section>}
      {section.id === 'server' && <section className="server-setting">
        <h4>{settings.message}</h4>
        <p>{settings.detail}</p>
      </section>}
    </div>
    <IconButton icon="close" label="설정 닫기" onClick={() => dialog.current?.close()} />
  </dialog>
}
