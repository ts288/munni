/// <reference types="vite/client" />
import { useState } from 'react'
import type { Plan } from '../shared/plan'
import { deployTargets, readyForChecks, type DevInput, type DevStatus, type unpassedTests } from '../shared/dev'

if (typeof document !== 'undefined') void import('./DevPanel.css')

interface Props {
  plan: Plan
  status?: DevStatus
  testWarnings?: ReturnType<typeof unpassedTests>
  run: (input: DevInput) => void
  busy: boolean
  deploying?: boolean
  error?: string
  requestFix: (body: string) => void
}

const healthText = {
  healthy: '정상', running: '실행 중 · 상태 검사 없음', starting: '시작 중',
  unhealthy: '상태 검사 실패', stopped: '중지됨', missing: '컨테이너 없음',
}
const changeText = {
  same: '변경 없음', source: '빌드 입력 변경', image: '실행 이미지 변경',
  missing: '새로 기동', unknown: '비교 기록 없음', workspace: '다른 Workspace 교체',
}

export function DevPanel(props: Props) {
  const { plan, status, busy, error, run } = props
  const { dev, taskId, id: planId, revision } = plan
  if (!dev) return <p className="sidebar-empty">계획에 Dev 환경이 없어요.</p>
  const current = status?.taskId === taskId && status.planId === planId && status.revision === revision ? status : undefined
  return <section className="dev-panel" aria-label="Dev 환경" aria-busy={busy}>
    <header>
      <strong>{dev.project}</strong>
      <button disabled={busy} onClick={() => run({ taskId, planId, revision, action: 'inspect' })}>변경 재조회</button>
    </header>
    <code>{dev.composeFile}</code>
    <p role="status">{props.deploying ? '배포 중' : busy ? '처리 중…' : current?.label}</p>
    {error && <p role="alert">{error}</p>}
    {current && <Preview key={current.preview} {...props} status={current} />}
  </section>
}

function Preview({ plan, status, run, busy, deploying, requestFix, testWarnings = [] }: Props & { status: DevStatus }) {
  const [note, setNote] = useState('')
  const [initial, setInitial] = useState<string[]>([])
  const [emptySelection, setEmptySelection] = useState(false)
  const { services, retained, checks, logs, preview, taskId, planId, revision } = status
  const firstBuilds = services.filter(s => s.change === 'unknown').map(s => s.name)
  const targets = deployTargets(services, initial, status.lastDeployment)
  const redeploy = targets.length > 0 && targets.every(s => s.change === 'same')
  const keep = [...services.filter(s => !targets.includes(s)), ...retained]
  const failures = services.filter(s => s.failure || s.health === 'unhealthy' || s.health === 'stopped')
  const send = (action: Omit<DevInput, 'taskId' | 'planId' | 'revision'>) => run({ taskId, planId, revision, ...action })
  return <>
    {!deploying && status.notice && <p className="dev-notice" role="status">{status.notice}</p>}
    <header>
      <h3>서비스 상태</h3>
      {!!firstBuilds.length && <button type="button" disabled={busy || firstBuilds.every(name => initial.includes(name))}
        onClick={() => setInitial(firstBuilds)}>변경된 서비스 모두 빌드에 포함</button>}
    </header>
    {!!firstBuilds.length && <p>변경이 확인된 서비스는 자동으로 포함돼요. 모두 포함하면 첫 빌드 대상도 함께 선택돼요.</p>}
    {services.map(s => <article key={s.name}>
      <header>
        <strong>{s.name}</strong>
        <button disabled={busy || s.health === 'missing'} onClick={() => send({ action: 'logs', service: s.name })}>로그</button>
      </header>
      <p className={failures.includes(s) ? 'dev-failure' : undefined}>{healthText[s.health]} · {changeText[s.change]}</p>
      <code>{plan.dev!.services.find(service => service.name === s.name)?.worktree}</code>
      {s.image && <code title={s.image}>실행 이미지 {s.image.slice(7, 19)}</code>}
      {s.builtAt && <small>최근 빌드 {new Date(s.builtAt).toLocaleString('ko-KR')} · {s.owner}</small>}
      {s.failure && <p role="alert">{s.failure}</p>}
      {s.change === 'unknown' && <label>
        <input type="checkbox" disabled={busy} checked={initial.includes(s.name)}
          onChange={e => setInitial(e.target.checked ? [...initial, s.name] : initial.filter(name => name !== s.name))} />
        첫 빌드에 포함
      </label>}
      {logs?.service === s.name && <details open>
        <summary>최근 로그 · 민감 정보 의심 줄 숨김</summary>
        <pre>{logs.text || '기록이 없어요.'}</pre>
      </details>}
    </article>)}
    <h3>배포 미리보기</h3>
    <p>빌드 및 기동 · {targets.map(s => s.name).join(', ') || '없음'}</p>
    <p>유지 · {keep.map(s => s.name).join(', ') || '없음'}</p>
    {targets.some(s => s.change === 'workspace') &&
      <p className="dev-notice">다른 Workspace에서 배포한 서비스가 교체됩니다.</p>}
    <small>의존 서비스와 기존 볼륨은 유지합니다.</small>
    {!!testWarnings.length && <details>
      <summary className="dev-notice">통과하지 않은 테스트 {testWarnings.length}건 · 배포 전 확인 필요</summary>
      {testWarnings.map(test => <p key={test.id}>{test.label}</p>)}
    </details>}
    <div className="dev-actions">
      <button className="primary-button" disabled={busy} onClick={() => {
        if (!targets.length) return setEmptySelection(true)
        send({ action: 'deploy', preview, initial, redeploy })
      }}>{deploying ? '배포 중' : readyForChecks(targets) ? '재배포' : `배포 실행 (${targets.length})`}</button>
      <button disabled={busy} onClick={() => send({ action: 'verify' })}>상태 재검증</button>
    </div>
    {emptySelection && !targets.length && <p role="status" className="dev-notice">
      {firstBuilds.length ? '빌드할 서비스를 하나 이상 선택해 주세요.' : '배포할 변경 사항이 없어요.'}
    </p>}
    {!!checks.length && <>
      <h3>수동 시나리오 · {checks.filter(Boolean).length}/{checks.length}</h3>
      {!readyForChecks(services) && <p>배포 후 서비스가 실행되면 확인할 수 있어요.</p>}
      {plan.dev!.scenarios.map((scenario, i) => <label key={i}>
        <input type="checkbox" disabled={busy || !readyForChecks(services)} checked={checks[i]}
          onChange={e => send({ action: 'manual', preview, scenario: i, checked: e.target.checked })} />
        {scenario}
      </label>)}
    </>}
    <details className="dev-fix" open={failures.length > 0}>
      <summary>메인 에이전트에게 수정 요청</summary>
      <textarea value={note} rows={3} maxLength={2000} disabled={busy}
        aria-label="Dev 환경에서 확인한 문제" placeholder="어떤 동작이 예상과 달랐나요?"
        onChange={event => setNote(event.target.value)} />
      <button disabled={busy || (!note.trim() && !failures.length)} onClick={() => requestFix([
        'Dev 환경의 실패 원인을 확인하고 수정해 주세요.',
        ...failures.map(s => s.name + ' · ' + (s.failure ?? healthText[s.health])), note.trim(),
      ].filter(Boolean).join('\n'))}>수정 요청</button>
    </details>
  </>
}
