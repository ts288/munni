import { useEffect, useRef, useState } from 'react'
import type { PairRequest, PaneLink, TaskChoice } from '../shared/types'
import { Icon, IconButton } from './icons'

interface Props {
  pane: PaneLink
  terminal: string
  initialCwd: string
  linked: () => void
}

export function PairPrompt({ pane, request, terminal, report }: Pick<Props, 'pane' | 'terminal'> & {
  request: PairRequest; report: (error: unknown) => void
}) {
  const [hidden, setHidden] = useState(false)
  const [waiting, setWaiting] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setHidden(true), request.expiresAt - Date.now())
    return () => window.clearTimeout(timer)
  }, [request.expiresAt])
  if (hidden || request.expiresAt <= Date.now()) return null
  return <div className="pair-prompt" role="status">
    <span title={request.cwd}>{request.provider === 'codex' ? 'Codex' : 'Claude Code'} · {request.cwd.split('/').pop()} ·
      Confirm only if the code in this conversation matches <strong>{request.code}</strong></span>
    <button className="quiet-button" disabled={waiting} onClick={() => {
      setWaiting(true)
      void window.munni.layout.pair(pane, request.code).then(() => setHidden(true)).catch(reason => {
        setWaiting(false)
        report(reason)
      })
    }}>Pair with {terminal}</button>
    <button className="text-action" onClick={() => setHidden(true)}>Dismiss</button>
  </div>
}

type PickerProps = Partial<Props> & { openWorkspace: (taskId: string) => Promise<void> }

function message(reason: unknown) {
  const text = reason instanceof Error ? reason.message : String(reason)
  return text.includes('Unknown terminal server method')
    ? 'Saved workspaces require a terminal server update. Finish active sessions before restarting the server.'
    : text.replace(/^Error invoking remote method '[^']+': Error: /, '')
}

export function WorkspaceDialog({ openWorkspace, dismiss }: Pick<PickerProps, 'openWorkspace'> & { dismiss: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  return <dialog ref={dialog} className="workspace-dialog task-recovery" aria-label="Saved workspaces"
    onCancel={dismiss} onClick={event => { if (event.target === dialog.current) dismiss() }}>
    <div>
      <IconButton icon="close" label="Close saved workspaces" onClick={dismiss} />
      <TaskPicker openWorkspace={openWorkspace} />
    </div>
  </dialog>
}

export function TaskPicker({ pane, terminal, initialCwd = '', linked, openWorkspace }: PickerProps) {
  const [tasks, setTasks] = useState<TaskChoice[]>()
  const [search, setSearch] = useState('')
  const [mode, setMode] = useState<'open' | 'create' | 'link'>('open')
  const creating = mode === 'create'
  const [title, setTitle] = useState('')
  const [project, setProject] = useState(initialCwd)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [busy, setBusy] = useState(false)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    let generation = 0
    const refresh = () => {
      const current = ++generation
      void window.munni.tasks.list().then(result => {
        if (current === generation) setTasks(result.filter(task => !task.parentTaskId))
      }).catch(reason => {
        if (current === generation) setError(message(reason))
      })
    }
    const off = window.munni.terminal.onChanged(event => {
      if (event && ['task.changed', 'layout.changed', 'session.created', 'session.removed'].includes(event.event)) refresh()
    })
    refresh()
    return () => { mounted.current = false; generation++; off() }
  }, [retry])

  async function submit(taskId?: string) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      if (taskId && mode === 'open') await openWorkspace(taskId)
      else if (pane) {
        if (taskId) await window.munni.tasks.link(pane, taskId)
        else await window.munni.tasks.create(pane, title.trim(), project.trim())
        if (mounted.current) linked?.()
      }
    } catch (reason) {
      if (!mounted.current) return
      setError(message(reason))
    } finally { if (mounted.current) setBusy(false) }
  }
  const query = search.trim().toLowerCase()
  const matches = tasks?.filter(t => (mode !== 'link' || !t.historyOnly) && [t.title, t.projectId, t.effectiveWorkingDirectory, t.id]
    .some(value => value.toLowerCase().includes(query)))

  return <section className="task-picker" aria-label="Saved workspaces">
    <h3>{creating ? 'Create new task' : mode === 'link' ? 'Link existing task' : 'Saved workspaces'}</h3>
    <p>{mode === 'open' ? 'Switch to an open workspace or restore its terminals and linked conversations.'
      : 'Terminal ' + terminal + ' · Shell directory stays unchanged.'}</p>
    {error && <div role="alert">{error} <button className="text-action" onClick={() => {
      setError(''); setRetry(n => n + 1)
    }}>Refresh</button></div>}
    {creating ? <form onSubmit={event => { event.preventDefault(); void submit() }}>
      <label>Task name<input required value={title} onChange={event => setTitle(event.target.value)} /></label>
      <label>Project directory<input required value={project} onChange={event => setProject(event.target.value)} /></label>
      <button type="submit" className="primary-button" disabled={busy || !title.trim() || !project.trim()}>Create &amp; link</button>
    </form> : <>
      <input type="search" aria-label="Search tasks" placeholder="Search tasks or projects" value={search}
        onChange={event => setSearch(event.target.value)} />
      {!matches && !error && <p role="status">Loading tasks…</p>}
      {matches?.length === 0 && <p>{query ? 'No matching tasks.' : 'No saved tasks yet.'}</p>}
      <ul>{matches?.map(task => <li key={task.id}>
        <button type="button" className="task-option" disabled={busy} title={task.effectiveWorkingDirectory + '\n' + task.id}
          onClick={() => void submit(task.id)}>
          <strong>{task.title}</strong>{mode === 'open' && <small className={task.openTabId ? 'open' : ''}>
            {task.openTabId ? 'Switch' : 'Restore'}
          </small>}
          <span>{task.projectId.split('/').pop() || '/'} · {task.historyOnly ? '작업 기록' : task.status.replace('_', ' ') + ' · ' + task.id.slice(0, 8)}</span>
        </button>
      </li>)}</ul>
    </>}
    {pane && <div className="picker-actions">
      {mode === 'open' ? <>
        <button className="text-action" disabled={busy} onClick={() => setMode('create')}>
          <Icon name="add" />Create new task
        </button>
        <button className="text-action" disabled={busy} onClick={() => setMode('link')}>
          <Icon name="branch" />Link existing task to this terminal
        </button>
      </> : <button className="text-action" disabled={busy} onClick={() => setMode('open')}>
        <Icon name="list" />Saved workspaces
      </button>}
    </div>}
  </section>
}
