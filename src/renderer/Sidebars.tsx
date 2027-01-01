import { useRef, useState, type ReactNode, type Ref } from 'react'
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels'
import { terminalPanes } from '../shared/layout'
import type { AgentState, Axis, Connection, TerminalSession, TerminalTab } from '../shared/types'
import { IconButton } from './icons'
import type { Work } from '../shared/work'
import { agentLabel, loadPreference, savePreference, sessionState, showContextMenu, terminalTabName } from './workspace'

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

function StatusDot({ state }: { state: AgentState }) {
  return <span className={'status-dot agent-' + state} role="img" title={labels[state]} aria-label={labels[state]} />
}

function groupState(states: AgentState[]): AgentState {
  return states.includes('waiting') ? 'waiting' : states.includes('error') ? 'error'
    : states.includes('done') ? 'done' : states.includes('running') ? 'running' : 'idle'
}

function AgentGroup({ name, state, count, children }: {
  name: string
  state: AgentState
  count: number
  children: ReactNode
}) {
  const [expanded, setExpanded] = useState(true)
  return <div className="agent-group">
    <button type="button" className="session-select agent-group-toggle" aria-expanded={expanded}
      title={name} onClick={() => setExpanded(!expanded)}>
      <StatusDot state={state} />
      <span className="session-name">{name}</span>
      <span className="agent-count">{count}</span>
    </button>
    {expanded && <ul aria-label={name}>{children}</ul>}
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
  const [grouped, setGrouped] = useState(() => loadPreference<boolean>('groupAgentsByWorkspace', false) === true)
  const connected = connection === 'connected'
  const agents = connected ? sessions.filter(session => session.processStatus === 'running' &&
    (session.agent === 'codex' || session.agent === 'claude')) : []
  const sessionById = new Map(sessions.map(session => [session.id, session]))
  function stateOf(session?: TerminalSession): AgentState {
    return connected ? sessionState(session, session?.taskId ? families.get(session.taskId) : undefined) : 'idle'
  }
  const locations = new Map<string, { workspace: string; page?: string }>()
  const workspaces = tabs.map(tab => {
    const members: TerminalSession[] = []
    const states: AgentState[] = []
    tab.pages.forEach((page, index) => {
      const label = terminalTabName(page, index, sessionById, families)
      for (const { sessionId } of terminalPanes(page)) {
        const session = sessionById.get(sessionId)
        states.push(stateOf(session))
        if (!session?.agent || session.processStatus !== 'running') continue
        members.push(session)
        locations.set(sessionId, { workspace: tab.name, page: agentLabel(session, families) === label ? undefined : label })
      }
    })
    return { tab, members, state: groupState(states) }
  })
  const detached = grouped ? agents.filter(session => !locations.has(session.id)) : []

  function agentRow(session: TerminalSession) {
    const agent = session.agent === 'codex' ? 'Codex' : 'Claude Code'
    const name = agentLabel(session, families)
    const location = locations.get(session.id)
    const context = [location?.workspace ?? 'Detached', location?.page].filter(Boolean).join(' · ')
    return <SidebarItem key={session.id} kind="session" item={{ id: session.id, name }} selected={active === session.id}
      connected={connected} select={select} rename={renameSession} remove={endSession}
      title={`${agent} · ${name} · ${context}\nInitial directory: ${session.initialCwd}`}
      indicator={<StatusDot state={stateOf(session)} />}>
      <span className="session-state">{[agent, grouped ? location?.page : context].filter(Boolean).join(' · ')}</span>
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
            {workspaces.map(({ tab, state }) => {
              const cwd = sessionById.get(tab.primarySessionId)?.initialCwd
              const directory = cwd?.split('/').pop()
              return <SidebarItem key={tab.id} kind="workspace" item={tab} selected={tab.id === activeTab?.id}
                connected={connected} select={choose} rename={renameTab} remove={closeTab}
                indicator={<StatusDot state={state} />}>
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
              onClick={() => {
                setGrouped(!grouped)
                savePreference('groupAgentsByWorkspace', !grouped)
              }} />
          </div>
          {grouped ? <div className="session-list agent-groups">
            {workspaces.map(({ tab, state, members }) => members.length > 0 &&
              <AgentGroup key={tab.id} name={tab.name} state={state} count={members.length}>
                {members.map(agentRow)}
              </AgentGroup>)}
            {detached.length > 0 && <AgentGroup name="Detached" state={groupState(detached.map(stateOf))} count={detached.length}>
              {detached.map(agentRow)}
            </AgentGroup>}
          </div> : <ul className="session-list">{agents.map(agentRow)}</ul>}
        </section>
      </Panel>}
    </PanelGroup>
  </aside>
}
