import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { Plan } from '../shared/plan'
import { workerProfile, workerModels, workerEfforts, type Choices, type WorkerExecution } from '../shared/worker-execution'
import { showContextMenu } from './workspace'
import { usePlan } from './useWork'

type Settings = {
  plan?: Plan | null
  choices?: Choices
  save: (key: string, choice: WorkerExecution | null) => Promise<void>
}
const Group = createContext<Settings | null>(null)

// All siblings share their parent plan and one snapshot of its overrides.
export function WorkerGroup({ parent, root, plan, children, connected }: {
  parent: string; root: boolean; plan?: Plan | null; children: ReactNode; connected: boolean
}) {
  const nested = usePlan(root ? undefined : parent, connected)
  const [choices, setChoices] = useState<Choices>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    window.munni.plans.choices(parent).then(data => {
      if (active) setChoices(data)
    }).catch(e => { if (active) setError(String(e)) })
    return () => { active = false }
  }, [parent])
  async function save(key: string, value: WorkerExecution | null) {
    try {
      setChoices(await window.munni.plans.choose(parent, key, value))
      setError('')
    } catch (e) { setError(String(e)) }
  }
  return <Group.Provider value={{ plan: root ? plan : nested?.plan, choices: connected ? choices : undefined, save }}>
    {(error || nested?.error) && <p role="alert">{error || nested?.error}</p>}
    {children}
  </Group.Provider>
}

function Choice<K extends string>({ label, options, value, disabled, select, hint, reset }: {
  label: string; options: Record<K, string>; value: K; disabled: boolean
  select: (key: K) => void; hint: string; reset?: () => void
}) {
  const menu = useRef<HTMLDivElement>(null)
  return <>
    <button type="button" aria-haspopup="menu" aria-label={label + ' · ' + options[value]}
      title={hint} disabled={disabled} onClick={event => {
        const target = menu.current!
        const rect = event.currentTarget.getBoundingClientRect()
        target.showPopover()
        target.style.left = Math.max(0, Math.min(rect.left, window.innerWidth - target.offsetWidth - 6)) + 'px'
        target.style.top = (rect.bottom + target.offsetHeight + 6 <= window.innerHeight
          ? rect.bottom + 4 : Math.max(0, rect.top - target.offsetHeight - 4)) + 'px'
        target.querySelector<HTMLButtonElement>('[aria-checked=true]')?.focus({ preventScroll: true })
      }}>{options[value]}</button>
    <div ref={menu} popover="auto" className="pane-actions worker-options" role="menu" aria-label={label}
      onKeyDown={event => {
        if (event.key === 'Tab') event.currentTarget.hidePopover()
        if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return
        event.preventDefault()
        const items = [...event.currentTarget.querySelectorAll('button')]
        const index = items.indexOf(event.target as HTMLButtonElement)
        items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus()
      }}>
      <span>{label}</span>
      {(Object.keys(options) as K[]).map(key => <button type="button" key={key} role="menuitemradio"
        aria-checked={key === value} onClick={() => { menu.current?.hidePopover(); select(key) }}>
        {options[key]}
      </button>)}
      <p>{hint}</p>
      {reset && <button type="button" role="menuitem" onClick={() => {
        menu.current?.hidePopover()
        reset()
      }}>추천 설정 복원</button>}
    </div>
  </>
}

export function WorkerNode({ id, className, viewPlan, children }: {
  id: string; className: string; viewPlan: (id: string) => void; children: ReactNode
}) {
  const menu = useRef<HTMLDivElement>(null)
  const { plan, choices, save } = useContext(Group)!
  const [busy, setBusy] = useState(false)
  const { key, recommendation, override, selected } = workerProfile(plan, id, choices)
  const { model, effort } = selected
  const hint = '추천 · ' + workerModels[recommendation.model] + ' / ' + workerEfforts[recommendation.effort] +
    ' — ' + recommendation.reason + ' 변경은 다음 실행부터 적용돼요.'
  function change(value: WorkerExecution | null) {
    setBusy(true)
    void save(key, value).finally(() => setBusy(false))
  }
  const shared = { disabled: !choices || plan === undefined || busy, hint, reset: override ? () => change(null) : undefined }
  return <div className={className} onContextMenu={event => {
    showContextMenu(event, menu.current!)
    menu.current?.querySelector('button')?.focus({ preventScroll: true })
  }}>
    {children}
    <div className="worker-execution" role="group" aria-label="다음 실행 설정">
      <Choice {...shared} label="Codex 모델" options={workerModels} value={model} select={model => change({ model, effort })} />
      <Choice {...shared} label="추론 수준" options={workerEfforts} value={effort} select={effort => change({ model, effort })} />
    </div>
    <div ref={menu} popover="auto" className="pane-actions sidebar-actions" role="menu" aria-label="하위 작업"
      onKeyDown={event => { if (event.key === 'Tab') event.currentTarget.hidePopover() }}>
      <button type="button" role="menuitem" onClick={() => {
        menu.current?.hidePopover()
        viewPlan(id)
      }}>계획 보기</button>
    </div>
  </div>
}
