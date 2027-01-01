import { useRef, useState, type ReactNode, type Ref } from 'react'
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels'
import { terminalPanes } from '../shared/layout'
import type { AgentState, Axis, Connection, TerminalSession, TerminalTab } from '../shared/types'
import { IconButton } from './icons'
import { discussionStatus } from '../shared/discussion'
import type { Work } from '../shared/work'
import { agentLabel, sessionState, showContextMenu, terminalTabName } from './workspace'

export function ResizeHandle({ axis = 'horizontal', label }: { axis?: Axis; label: string }) {
  return <PanelResizeHandle className={`resize-handle resize-${axis}`} aria-label={label} />
}

type ItemProps = {
  item: { id: string; name: string }
  selected: boolean
  connected: boolean
  select: (id: string) => void
  rename: (id: string, name: string) => void
  remove: (id: string) => void
}

function useItemActions(kind: 'workspace' | 'session' | 'tab', { item, connected, rename, remove }: ItemProps) {
  const { id, name } = item
  const menu = useRef<HTMLDivElement>(null)
  const [editing, setEditing] = useState(false)
  const editor = editing && <input className="session-rename" aria-label={`Rename ${kind}`} autoFocus
    defaultValue={name} maxLength={120} spellCheck={false} onFocus={event => event.currentTarget.select()}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key !== 'Escape' && event.key !== 'Enter') return
      event.preventDefault()
      if (event.key === 'Escape') event.currentTarget.value = name
      event.currentTarget.blur()
    }}
    onBlur={event => {
      const value = event.currentTarget.value.trim()
      setEditing(false)
      if (connected && value && value !== name) rename(id, value)
    }} />
  function onContextMenu(event: React.MouseEvent) {
    if (editing || !menu.current) return
    showContextMenu(event, menu.current)
    menu.current.querySelector('button')?.focus({ preventScroll: true })
  }
  const actions = connected && <div ref={menu} popover="auto" className="pane-actions sidebar-actions"
    role="menu" aria-label={`${name} actions`} onKeyDown={event => {
      if (event.key === 'Tab') event.currentTarget.hidePopover()
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      event.preventDefault()
      const [first, last] = event.currentTarget.querySelectorAll('button')
      const next = event.target === first ? last : first
      next.focus()
    }}>
    <button type="button" role="menuitem" onClick={() => {
      menu.current?.hidePopover()
      setEditing(true)
    }}>Rename</button>
    <button type="button" role="menuitem" className="delete-item"
      title={kind === 'workspace' ? 'Close this workspace and keep its sessions running' :
        kind === 'tab' ? 'End all sessions in this tab' : 'End the session and its running processes'}
      onClick={() => {
        menu.current?.hidePopover()
        remove(id)
      }}>{kind === 'tab' ? 'Close' : `Delete ${kind}`}</button>
  </div>
  return { editor, onContextMenu, actions }
}

export function TerminalTabButton(props: ItemProps & { ref?: Ref<HTMLDivElement>; names?: string[]; shortcut?: number }) {
  const { item, selected, select, ref, names, shortcut } = props
  const { editor, onContextMenu, actions } = useItemActions('tab', props)
  return <div ref={ref} className={`terminal-tab ${selected ? 'selected' : ''}`} onContextMenu={onContextMenu}>
    <button type="button" className="terminal-tab-select" aria-current={selected || undefined}
      disabled={!!editor} onClick={() => select(item.id)} aria-keyshortcuts={shortcut ? 'Meta+' + shortcut : undefined}
      title={shortcut ? [names?.join('\n') ?? item.name, '⌘' + shortcut].join('  ·  ') : names?.join('\n')}>
      <span title={names ? undefined : item.name}>{item.name}</span>
      {names && names.length > 1 && <small aria-label={names.length + ' sessions'}>· {names.length}</small>}
    </button>
    {editor}
    {actions}
  </div>
}

function SidebarItem(props: ItemProps & {
  kind: 'workspace' | 'session'
  title?: string
  indicator: ReactNode
  children: ReactNode
}) {
  const { kind, item: { id, name }, selected, connected, select, remove, title, indicator, children } = props
  const { editor, onContextMenu, actions } = useItemActions(kind, props)
  const content = <>
    {indicator}
    <span className="session-text">
      {editor || <span className="session-name" title={title ?? name}>{name}</span>}
      {children}
    </span>
  </>
  return <li className={selected ? 'selected' : ''} onContextMenu={onContextMenu}>
    {editor ? <div className="session-select">{content}</div> :
      <button type="button" className="session-select" aria-current={selected || undefined}
        onClick={() => select(id)} title={title}>{content}</button>}
    {kind === 'workspace' && !editor && <IconButton icon="close" label={`Close ${name}`}
      disabled={!connected} onClick={() => remove(id)} />}
    {actions}
  </li>
}

const labels = {
  idle: 'Idle', running: 'Running', waiting: 'Needs attention · Input or permission required',
  done: 'Completed · Unread', error: 'Failed · Unread',
}

function StatusDot({ states }: { states: AgentState[] }) {
  const state = states.includes('waiting') ? 'waiting' : states.includes('running') ? 'running'
    : states.includes('done') ? 'done' : states.includes('error') ? 'error' : 'idle'
  const label = labels[state]
  return <span className={'status-dot agent-' + state}
    role="img" title={label} aria-label={label} />
}

function AgentGroup({ name, indicator, count, children }: {
  name: string
  indicator: ReactNode
  count: number
  children: ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  return <div className="agent-group">
    <button type="button" className="session-select agent-group-toggle" aria-expanded={expanded}
      title={name} onClick={() => setExpanded(!expanded)}>
      {indicator}
      <span className="session-name">{name}</span>
      <span className="agent-count">{count}</span>
    </button>
    <ul aria-label={name} hidden={!expanded}>{children}</ul>
  </div>
}

export function SessionsSidebar({
  sessions, tabs, active, families, connection, creating, select, endSession, activeTab, newWorkspace, choose, closeTab,
  renameTab, renameSession, browse, collapse,
}: {
  families: Map<string, Work>
  activeTab?: TerminalTab
  newWorkspace: () => void
  browse: () => void
  collapse: () => void
  choose: (id: string) => void
  closeTab: (id: string) => void
  renameTab: (id: string, name: string) => void
  renameSession: (id: string, name: string) => void
  sessions: TerminalSession[]
  tabs: TerminalTab[]
  active?: string
  connection: Connection
  creating: boolean
  select: (id: string) => void
  endSession: (id: string) => void
}) {
  const [grouped, setGrouped] = useState(true)
  const connected = connection === 'connected'
  const agents = connected ? sessions.filter(session => session.processStatus === 'running' &&
    (session.agent === 'codex' || session.agent === 'claude')) : []
  const sessionById = new Map(sessions.map(session => [session.id, session]))
  function stateOf(session?: TerminalSession, workspaceId?: string): AgentState {
    if (!connected || !session) return 'idle'
    const work = session.taskId ? families.get(session.taskId) : undefined
    // A prior turn's unanswered form remains available in chat, workspace
    // actions, the Tree and close warnings. It cannot stop the next yellow dot.
    const { agentWait, agentState } = session
    if (agentWait?.kind === 'question' && (agentState === 'done' || agentState === 'idle' ||
        (agentState === 'running' && agentWait.previousTurn)))
      return sessionState({ ...session, agentWait: undefined }, work, workspaceId)
    return sessionState(session, work, workspaceId)
  }
  const locations = new Map<string, { workspaceId: string; workspace: string; page?: string; state: AgentState }>()
  const workspaces = tabs.map(tab => {
    const roots = new Set<Work>()
    const linked = new Set<string>()
    const members: TerminalSession[] = []
    const states: AgentState[] = []
    tab.pages.forEach((page, index) => {
      const label = terminalTabName(page, index, sessionById, families)
      for (const { sessionId } of terminalPanes(page)) {
        const session = sessionById.get(sessionId)
        const work = connected && session?.taskId && families.get(session.taskId)
        if (work && session.taskId === work.rootId) roots.add(work)
        if (session?.taskId && session.processStatus === 'running') linked.add(session.taskId)
        const state = stateOf(session, tab.id)
        states.push(state)
        if (!session?.agent || session.processStatus !== 'running') continue
        members.push(session)
        locations.set(sessionId, { workspaceId: tab.id, workspace: tab.name, state,
          page: agentLabel(session, families) === label ? undefined : label })
      }
    })
    // A worker can leave an unresolved Task request after its terminal closes.
    // An exited pane or a live pane elsewhere cannot surface this workspace’s request.
    let request, progress
    for (const work of roots) {
      for (const node of work.nodes) {
        if (!node.worker || linked.has(node.id)) continue
        const note = work.open.find(e => e.taskId === node.id && (!e.workspaceId || e.workspaceId === tab.id))
        const name = node.tabName ?? node.title
        if (note) request ??= (note.kind === 'approval' ? '승인 대기' : '답변 대기') + ' · ' + name + ' · ' + note.summary
        else if (node.status === 'in_progress') progress ??= '작업 중 · ' + name
      }
    }
    if (request) states.push('waiting')
    else if (progress) states.push('running')
    const waiting = members.find(s => locations.get(s.id)?.state === 'waiting')
    const running = members.find(s => locations.get(s.id)?.state === 'running')
    const planning = [...roots].filter(w => w.discussion && !w.nodes.find(n => n.id === w.rootId)?.planRevision)
    const only = planning.length === 1 ? planning[0].discussion : undefined
    const topic = only?.nodes.find(n => n.id === only.currentId)
    const activity = (waiting && '개입 필요 · ' + agentLabel(waiting, families)) ?? request ??
      (running && '작업 중 · ' + agentLabel(running, families)) ?? progress ?? (topic && discussionStatus(topic))
    return { tab, members, activity, indicator: <StatusDot states={states} /> }
  })
  const detached = grouped ? agents.filter(session => !locations.has(session.id)) : []

  function agentRow(session: TerminalSession) {
    const agent = session.agent === 'codex' ? 'Codex' : 'Claude Code'
    const name = agentLabel(session, families)
    const location = locations.get(session.id)
    const work = session.taskId ? families.get(session.taskId) : undefined
    const task = work?.nodes.find(n => n.id === session.taskId)
    const note = work?.open.find(e => e.taskId === session.taskId && (!e.sessionId || e.sessionId === session.id) &&
      (!e.conversationRef || e.conversationRef === session.conversationRef) &&
      (!e.workspaceId || e.workspaceId === location?.workspaceId))
    const attention = location?.state === 'waiting' ? [
      session.agentWait?.kind === 'permission' || note?.kind === 'approval' ? '승인 대기' : '답변 대기',
      note?.summary,
    ].filter(Boolean).join(' · ') : location?.state === 'running' ? '작업 중' : undefined
    const tree = task && task.id === work?.rootId && !task.planRevision ? work.discussion : undefined
    const current = tree?.nodes.find(n => n.id === tree.currentId)
    const context = [location?.workspace ?? 'Detached', location?.page].filter(Boolean).join(' · ')
    return <SidebarItem key={session.id} kind="session" item={{ id: session.id, name }} selected={active === session.id}
      connected={connected} select={select} rename={renameSession} remove={endSession}
      title={`${agent} · ${name} · ${context}\nInitial directory: ${session.initialCwd}`}
      indicator={<StatusDot states={[location?.state ?? stateOf(session)]} />}>
      <span className="session-state">{[task && (task.worker ? '작업자' : '메인'), agent, grouped ? location?.page : context].filter(Boolean).join(' · ')}</span>
      {attention && <span className="session-state" title={attention}>{attention}</span>}
      {current && !attention && <span className="session-state discussion-topic" title={current.title}>{current.caption || current.title}</span>}
    </SidebarItem>
  }
  return <aside className="sidebar sessions-sidebar" aria-label="Workspaces and agents">
    <PanelGroup direction="vertical" autoSaveId="munni.sidebar">
      <Panel id="tabs" order={1} defaultSize={agents.length ? 43 : 100} minSize={18}>
        <section className="tabs-section" aria-label="Workspaces">
          <div className="section-bar">
            <h2 className="region-heading">
              <button className="workspace-picker" type="button" aria-haspopup="dialog" aria-label="Saved workspaces"
                title="Saved workspaces" disabled={!connected} onClick={browse}>workspaces</button>
            </h2>
            <div className="workspace-actions">
              <IconButton icon="left" label="Hide left sidebar" aria-expanded={true} onClick={collapse} />
              <IconButton icon="add" label="New workspace" disabled={!connected || creating}
                onClick={newWorkspace} />
            </div>
          </div>
          {connected && !tabs.length && <p className="sidebar-empty">No workspaces</p>}
          <ul className="session-list">
            {workspaces.map(({ tab, indicator, activity }) => {
              const cwd = sessionById.get(tab.primarySessionId)?.initialCwd
              const directory = cwd?.split('/').pop()
              return <SidebarItem key={tab.id} kind="workspace" item={tab} selected={tab.id === activeTab?.id}
                connected={connected} select={choose} rename={renameTab} remove={closeTab}
                indicator={indicator}>
                {activity && <span className="session-state" title={activity}>{activity}</span>}
                {directory && directory !== tab.name && <span className="session-state" title={cwd}>{directory}</span>}
              </SidebarItem>
            })}
          </ul>
        </section>
      </Panel>
      {agents.length > 0 && <ResizeHandle axis="vertical" label="Resize workspaces and agents" />}
      {agents.length > 0 && <Panel id="session-list" order={2} defaultSize={57} minSize={18}>
        <section className="sessions-section" aria-label="Agents">
          <div className="section-bar">
            <h2 className="region-heading">agents</h2>
            <IconButton icon="group" label="Group agents by workspace" aria-pressed={grouped}
              onClick={() => setGrouped(value => !value)} />
          </div>
          {grouped ? <div className="session-list agent-groups">
            {workspaces.map(({ tab, indicator, members }) => members.length > 0 &&
              <AgentGroup key={tab.id} name={tab.name} indicator={indicator} count={members.length}>
                {members.map(agentRow)}
              </AgentGroup>)}
            {detached.length > 0 && <AgentGroup name="Detached"
              indicator={<StatusDot states={detached.map(session => stateOf(session))} />} count={detached.length}>
              {detached.map(agentRow)}
            </AgentGroup>}
          </div> : <ul className="session-list">{agents.map(agentRow)}</ul>}
        </section>
      </Panel>}
    </PanelGroup>
  </aside>
}
