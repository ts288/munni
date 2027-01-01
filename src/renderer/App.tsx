import { Activity, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Panel, PanelGroup, type ImperativePanelHandle,
} from 'react-resizable-panels'
import { containsPane, terminalPanes } from '../shared/layout'
import type {
  LayoutSnapshot, PaneTree, SplitDirection,
} from '../shared/types'
import { Icon, IconButton } from './icons'
import { useConnection, useLayoutSync, useTerminalSeen } from './useLayoutSync'
import { useDev } from './useDev'
import { DiscussionBrowse, DiscussionMap } from './Discussion'
import { DetailSidebar } from './Details'
import { WorkspaceActions } from './WorkspaceActions'
import type { CommitLink } from '../shared/requests'
import { issueDestination } from './board-navigation'
import type { RepoChoice } from './repositories'
import { RepositoryChanges, RepositoryDetails, selectedRepo, useWorkspaceGit } from './RepositoryChanges'
import { RequestDetails, RequestOverview, useRequests } from './Requests'
import { TreeView } from './TreeView'
import { treeFeedback } from './plan-feedback'
import { agentOrder, plannedAgents } from './plan-tree'
import { Surface, WorkspaceViewSwitch, type WorkspaceView } from './WorkspaceViews'
import { usePlan, useWork } from './useWork'
import { ResizeHandle, SessionsSidebar, TerminalTabButton } from './Sidebars'
import { TerminalTabStrip } from './TerminalTabStrip'
import { Settings } from './Settings'
import { TerminalView } from './TerminalView'
import { PairPrompt, TaskPicker, WorkspaceDialog } from './TaskPicker'
import { activePane, agentLabel, closePrompt, loadPreference, loadSelection, pageId, pagePane, rememberPageFocus, rememberSelection, savePreference, terminalTabName } from './workspace'

const { terminal, server, layout } = window.munni
const sidebarSize = Math.max(12, Math.min(28, 256 / window.innerWidth * 100))

function focusedTerminal() {
  return document.activeElement?.closest('.terminal-surface')?.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId
}

function PaneLayout({ pane }: { pane: PaneTree }) {
  if (pane.kind === 'terminal') return <div id={`pane-slot-${pane.id}`} className="h-full" />
  return <PanelGroup direction={pane.direction} autoSaveId={`munni.split.${pane.id}`} className="split-group">
    <Panel id={pane.first.id} order={1} minSize={12} defaultSize={50}><PaneLayout pane={pane.first} /></Panel>
    <ResizeHandle axis={pane.direction} label="Resize terminal panes" />
    <Panel id={pane.second.id} order={2} minSize={12} defaultSize={50}><PaneLayout pane={pane.second} /></Panel>
  </PanelGroup>
}

const statusLabels = { connected: 'Connected', connecting: 'Connecting', disconnected: 'Disconnected' }

export function App() {
  const [{ snapshot: { sessions, tabs, pairing, resumableTasks }, selection, loaded }, setView] = useState(() => ({
    snapshot: { sessions: [], tabs: [] } as LayoutSnapshot,
    selection: loadSelection(),
    loaded: false,
  }))
  const shown = useRef(false)
  const [productName, setProductName] = useState<string>()
  const [hasFrame, setHasFrame] = useState(false)
  const onFirstFrame = useCallback(() => setHasFrame(true), [])
  const [overviewTabs, setOverviewTabs] = useState(() => loadPreference<Record<string, boolean>>('overviewTabs', {}))
  const [planTarget, setPlanTarget] = useState<{ tabId: string; id: string }>()
  useEffect(() => { savePreference('overviewTabs', overviewTabs) }, [overviewTabs])
  const [treeTabs, setTreeTabs] = useState(() => loadPreference<Record<string, boolean>>('treeTabs', {}))
  const [map, setMap] = useState<{ taskId: string; sessionId: string; initial: string; from: WorkspaceView }>()
  const [browsed, browse] = useState<{ scope: string; id: string }>()
  const quote = useRef<((text: string) => boolean) | null>(null)
  const [panelTabs, setPanelTabs] = useState(() => loadPreference<Record<string, boolean>>('panelTabs', {}))
  useEffect(() => { savePreference('panelTabs', panelTabs) }, [panelTabs])
  const [inspected, setInspected] = useState(() => loadPreference<Record<string, string>>('inspected', {}))
  const [planOpen, setPlanOpen] = useState(0)
  useEffect(() => { savePreference('treeTabs', treeTabs) }, [treeTabs])
  useEffect(() => { savePreference('inspected', inspected) }, [inspected])
  const [focusRequest, setFocusRequest] = useState<{ tabId: string; paneId?: string; stamp: number }>()
  const selectionVersion = useRef(0)
  const workerFromTree = useRef<string | undefined>(undefined)
  const activeTab = tabs.find(tab => tab.id === selection.tabId)
  const activePaneId = activeTab && activePane(activeTab, selection)
  const activeSession = sessions.find(session => session.paneId === activePaneId)
  const taskId = activeSession?.processStatus === 'running' ? activeSession.taskId : undefined
  const [visited, setVisited] = useState(() => new Set<string>())
  useEffect(() => {
    if (!selection.tabId) return
    setVisited(current => current.has(selection.tabId) ? current : new Set(current).add(selection.tabId))
  }, [selection.tabId])
  const mountedTabs = tabs.filter(tab => tab.id === activeTab?.id || visited.has(tab.id))

  const [error, setError] = useState('')
  const [creating, setCreating] = useState(false)
  const [browsing, setBrowsing] = useState(false)
  const creation = useRef(false)
  const [reconnecting, setReconnecting] = useState(false)
  const left = useRef<ImperativePanelHandle>(null)
  const right = useRef<ImperativePanelHandle>(null)
  const centerSlot = useRef<HTMLDivElement>(null)
  const rightSlot = useRef<HTMLDivElement>(null)
  const [leftCollapsed, setLeftCollapsed] = useState(false)
  const [rightCollapsed, setRightCollapsed] = useState(true)
  const sessionById = new Map(sessions.map(session => [session.id, session]))
  const selectedTerminal = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    selectedTerminal.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activePaneId, tabs, leftCollapsed, rightCollapsed])

  const report = useCallback((error: unknown) => {
    setError(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : String(error))
  }, [])
  useEffect(() => window.munni.settings.onNotificationError(report), [report])

  const reset = useCallback(() => {
    setView(current => ({ ...current, loaded: false }))
    setHasFrame(false)
  }, [])
  const [{ status: connection, error: connectionError }, setConnection] = useConnection(reset, report)
  const connected = connection === 'connected'
  const [modeRequest,setModeRequest] = useState<{paneId:string; terminal:boolean}>()
  useEffect(() => window.munni.quick?.onReveal?.(setModeRequest),[])
  const [quickKey, setQuickKey] = useState<string>()
  // A packaged renderer can be refreshed while the previous desktop process
  // is still running. Only offer the button once its IPC endpoint is live.
  useEffect(() => { void window.munni.quick?.shortcut().then(setQuickKey).catch(() => {}) }, [])

  const focusPane = useCallback((tabId: string, paneId?: string) => {
    setView(current => {
      const panes = current.selection.panes
      const selection = { tabId, panes: paneId ? { ...panes, [tabId]: paneId } : panes }
      return { ...current, selection }
    })
    setFocusRequest({ tabId, paneId, stamp: ++selectionVersion.current })
  }, [])
  const choose = useCallback((tabId: string, paneId?: string) => {
    setMap(undefined)
    workerFromTree.current = undefined
    if (paneId) {
      setTreeTabs(current => current[tabId] ? { ...current, [tabId]: false } : current)
      setPanelTabs(current => current[tabId] ? { ...current, [tabId]: false } : current)
    }
    focusPane(tabId, paneId)
  }, [focusPane])
  const applyLayout = useCallback((snapshot: LayoutSnapshot) => {
    setView(current => ({
      loaded: true, snapshot, selection: rememberSelection(snapshot.tabs, current.selection, current.snapshot.tabs),
    }))
  }, [])
  const focusLayout = useCallback((tabId: string, paneId?: string) => {
    if (paneId) document.querySelector<HTMLDialogElement>('.settings-dialog[open]')?.close()
    setBrowsing(false)
    choose(tabId, paneId)
  }, [choose])
  const { snapshotFailed, refresh } = useLayoutSync(connected, selectionVersion, applyLayout, focusLayout, report)
  const { families, delivered } = useWork(sessions, connected, report)
  // Panel enlarges whatever the user was inspecting, including a Tree node
  // or integration tests that aren't the active terminal's Task.
  const panelView = !!activeTab && !!panelTabs[activeTab.id]
  const treeContext = !!activeTab && !!treeTabs[activeTab.id]
  const tree = treeContext && !panelView
  const terminalVisible = !tree && (!panelView || !rightCollapsed)
  const detailsVisible = panelView || !rightCollapsed
  useEffect(() => {
    if (shown.current) return
    if (connection === 'disconnected' || snapshotFailed || (loaded && (!activeTab || panelView || tree || hasFrame))) {
      shown.current = true
      void window.munni.ready().then(setProductName).catch(report)
    }
  }, [connection, snapshotFailed, loaded, activeTab, panelView, tree, hasFrame])
  useTerminalSeen(activeSession, connected && loaded && terminalVisible && !browsing, report)
  const linked = taskId ?? activeTab?.taskId ?? activeTab?.pages.flatMap(page => [...terminalPanes(page)])
    .map(leaf => sessionById.get(leaf.sessionId)?.taskId).find(Boolean)
  const overview = treeContext && !!activeTab && (overviewTabs[activeTab.id] ?? !linked)
  const requests = useRequests(overview ? activeTab?.id : undefined, connected, report)
  const { nav } = requests
  const { repositoryMode, choice } = nav.page
  const chooseRepo = (choice: RepoChoice) => nav.update({choice})
  const setRepositoryMode = (repositoryMode: boolean) => nav.update({repositoryMode})
  const git = useWorkspaceGit(overview && connected ? activeTab?.id : undefined, requests.links, repositoryMode)
  const repo = selectedRepo(git.repos,choice)
  function expandDetails() {
    if (window.innerWidth < 980) switchView('panel')
    else right.current?.expand(26)
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.request-inspector')?.focus())
  }
  function origin(link: CommitLink) {
    if (link.taskId) {
      const family = families.get(link.taskId)
      if (!family) return report(new Error('연결된 Task가 현재 워크스페이스에 없어요.'))
      showTree(false, link.taskId)
      setInspected(old => ({...old,[activeTab!.id+'.'+family.rootId]:link.taskId!}))
      return
    }
    nav.visit(issueDestination(nav.page,link.requestId!,requests.links),panelView)
    expandDetails()
    requestAnimationFrame(() => {
      document.querySelector('.target-turn')?.scrollIntoView({block:'nearest'})
      document.querySelector('.request-card[aria-pressed=true]')?.scrollIntoView({block:'nearest'})
    })
  }
  function openCommit(link: CommitLink) {
    const pending = git.repos.find(r => r.repoId === link.repoId)?.commits.some(c => c.sha === link.sha)
    nav.visit({ repositoryMode:true, choice:{repoId:link.repoId,sha:link.sha,category:pending ? 'commits' : 'history'} },panelView)
    expandDetails()
    requestAnimationFrame(()=>document.querySelector('.repo-commit-row[data-selected=true]')?.scrollIntoView({block:'nearest'}))
  }
  function returnToList() {
    const previous = nav.back()
    if (previous) {
      if (previous.panel !== panelView) switchView(previous.panel ? 'panel' : 'tree')
      return
    }
    if (panelView) switchView('tree')
    requestAnimationFrame(() => document.querySelector<HTMLElement>(repositoryMode ? '.repo-commit-row[data-selected=true] button' : '.request-card[aria-pressed=true]')?.focus())
  }
  const workspaceSessions = activeTab?.pages.flatMap(page => [...terminalPanes(page)])
    .flatMap(leaf => sessionById.get(leaf.sessionId) ?? []) ?? []
  const plans = [...new Set(workspaceSessions.flatMap(session => session.taskId ? families.get(session.taskId) ?? [] : []))]
  const target = planTarget && planTarget.tabId === activeTab?.id && plans.some(p => p.nodes.some(n => n.id === planTarget.id))
    ? planTarget.id : linked
  const mapOwner = map && panelView ? workspaceSessions.find(s => s.id === map.sessionId &&
    s.taskId && families.get(s.taskId)?.rootId === map.taskId) : undefined
  const familyTask = mapOwner ? mapOwner.taskId : treeContext ? target : taskId
  const work = familyTask ? families.get(familyTask) : undefined
  // Preserve the last known phase order and node numbers during a disconnect.
  const treePlan = usePlan(work?.rootId, connected, true)
  const planned = useMemo(() => treeContext && treePlan?.plan && work ? plannedAgents(treePlan.plan, work) : [], [treeContext, treePlan, work])
  const selectionKey = (activeTab?.id ?? '') + '.' + work?.rootId
  const inspectedId = inspected[selectionKey] ?? work?.rootId
  const integration = treeContext && !!inspectedId && work?.checks.some(c => c.level === 'integration' &&
    'integration:' + c.planTaskId === inspectedId) === true
  const group = treeContext ? treePlan?.plan?.groups?.find(g => 'group/' + g.id === inspectedId) : undefined
  const devSelected = treeContext && !overview && !!work && inspectedId === 'dev:' + work.rootId
  const dev = useDev(treePlan, devSelected, connected, sessions, work)
  const phase = planned.find(s => s.id === inspectedId)
  const assigned = treePlan?.plan?.phases?.find(p => 'phase/' + p.id === inspectedId)?.taskId
  const nodeId = treeContext ? (integration ? inspectedId!.slice('integration:'.length) : assigned ?? inspectedId) : taskId
  const selectedTask = work?.nodes.find(n => n.id === nodeId) ?? (treeContext ? work?.nodes[0] : undefined)
  const order = treeContext && work && !integration ? agentOrder(treePlan?.plan, work, planned) : []
  const index = order.indexOf(phase?.id ?? selectedTask?.id ?? '')
  const detailKey = 'detail.' + (treeContext ? selectionKey + '.' + inspectedId : activePaneId + '.' + taskId)
  const sideKey = (panelView ? 'terminalCollapsed.' : 'rightCollapsed.') + activeTab?.id
  function rememberSide(collapsed: boolean) {
    setRightCollapsed(collapsed)
    if (activeTab) savePreference(sideKey, collapsed)
  }
  useLayoutEffect(() => {
    const side = right.current
    if (!side || !activeTab) return
    const collapsed = loadPreference(sideKey, panelView ? false : side.isCollapsed())
    if (collapsed) side.collapse()
    else side.expand(panelView ? 26 : undefined)
  }, [sideKey])
  useLayoutEffect(() => {
    if (panelView && focusRequest?.paneId && focusRequest.tabId === activeTab?.id) right.current?.expand(26)
  }, [panelView, focusRequest, activeTab?.id])
  const discussion = work?.discussion
  const mapOpen = map && panelView && discussion && map.taskId === discussion.taskId &&
    (mapOwner || map.sessionId === activeSession?.id)
  const discussionScope = JSON.stringify([treeContext ? detailKey : mapOwner?.id ?? activeSession?.id, discussion?.taskId, discussion?.currentId])
  const reading = {
    selected: browsed?.scope === discussionScope ? browsed.id : undefined,
    choose: (id: string) => browse({ scope: discussionScope, id }),
  }
  const topic = discussion && taskId === discussion.taskId && !selectedTask?.planRevision && !treePlan?.plan
    ? discussion.nodes.find(n => n.id === discussion.currentId) : undefined
  function openMap(initial: string) {
    if (!discussion || !activeSession) return
    switchView('panel')
    setMap({ taskId: discussion.taskId, sessionId: activeSession.id, initial,
      from: panelView ? 'panel' : tree ? 'tree' : 'terminal' })
    right.current?.expand(26)
  }
  // A newly linked planning Task should expose its first recorded branch even
  // when the user was previously in a plain shell with a collapsed sidebar.
  useLayoutEffect(() => {
    if (discussion && !panelView && !tree && !work?.nodes.find(n => n.id === work.rootId)?.planRevision)
      right.current?.expand(26)
  }, [discussion?.taskId])
  const title = overview ? (repositoryMode ? repo?.repository : requests.selected?.title) ?? activeTab?.name : phase?.title ?? selectedTask?.title ?? activeTab?.name
  function showTree(overview: boolean, target?: string) {
    if (!activeTab) return
    const tabId = activeTab.id
    setPlanTarget(target ? { tabId, id: target } : undefined)
    setOverviewTabs(old => ({ ...old, [tabId]: overview }))
    if (panelView) switchView('tree')
    right.current?.expand()
  }
  const attention = activeTab && connected && loaded && <WorkspaceActions workspaceId={activeTab.id} works={plans}
    compact={!!discussion && !overview && !selectedTask?.planRevision}
    sessions={workspaceSessions} all={sessions} plan={treePlan?.plan}
    open={id => {
      const session = sessionById.get(id)
      if (session) setModeRequest({ paneId:session.paneId,terminal:true })
      setBrowsing(false)
      void selectSession(id, treeContext)
    }}
    review={id => {
      switchView('tree')
      showTree(false, id)
      setInspected(current => ({ ...current, [activeTab.id + '.' + id]: id }))
    }} />
  const windowTitle = [productName, title].filter(Boolean).join(' — ') || 'Terminal'
  useEffect(() => { document.title = windowTitle }, [windowTitle])
  function inspect(id: string) {
    setInspected(current => ({ ...current, [selectionKey]: id }))
    if (!panelView) right.current?.expand()
  }

  function switchView(view: WorkspaceView) {
    if (!activeTab) return
    const id = activeTab.id
    setMap(undefined)
    const showPanel = view === 'panel'
    if (showPanel !== panelView) {
      // Snapshot the outgoing side even if it has never been toggled.
      rememberSide(rightCollapsed)
      if (showPanel) savePreference('terminalCollapsed.' + id, false)
      setPanelTabs(current => ({ ...current, [id]: showPanel }))
    }
    if (view === 'terminal') return choose(id, activePaneId)
    setFocusRequest(undefined)
    // Clicking a running worker opens its terminal first. If Panel is the
    // next destination, bring back the same assignment and its Plan controls.
    if (!treeContext && work && taskId && taskId !== work.rootId && workerFromTree.current === activeSession?.id) {
      setInspected(current => ({ ...current, [selectionKey]: taskId }))
      setTreeTabs(current => ({ ...current, [id]: true }))
    }
    if (view === 'tree') {
      setTreeTabs(current => ({ ...current, [id]: true }))
      if (linked) {
        savePreference('rightCollapsed.' + id, false)
        if (!panelView) right.current?.expand()
      }
    }
  }

  const clearFocus = useCallback((stamp: number) => {
    setFocusRequest(current => current?.stamp === stamp ? undefined : current)
  }, [])

  useLayoutEffect(() => {
    if (!loaded) return
    savePreference('tabSelection', selection)
    if (activeTab && activePaneId) {
      savePreference('lastPane.' + activeTab.id, activePaneId)
      rememberPageFocus(activeTab, activePaneId)
    }
  }, [loaded, selection])

  // Stamp zero is reserved for a restored terminal. Its delayed attach must
  // never steal focus from a user already editing a workspace name.
  useLayoutEffect(() => {
    if (loaded && !panelView && !tree && activeTab && activePaneId && !focusRequest && document.activeElement === document.body) {
      setFocusRequest({ tabId: activeTab.id, paneId: activePaneId, stamp: 0 })
    }
  }, [loaded])

  async function createSession(action: 'tab' | 'terminal' | { paneId: string; direction: SplitDirection } = 'terminal') {
    if (creation.current || !connected || !loaded) return
    creation.current = true
    setCreating(true)
    setError('')
    const version = selectionVersion.current
    try {
      const pane = typeof action === 'object'
        ? await layout.splitPane({ target: { paneId: action.paneId }, direction: action.direction })
        : action === 'tab' || !activeTab ? await layout.createTab({}) : await layout.addPage(activeTab.id)
      if (version === selectionVersion.current) choose(pane.tabId, pane.paneId)
    } catch (error) { report(error) }
    finally { creation.current = false; setCreating(false) }
  }

  // Capture focus before React detaches the old split tree. A background
  // layout change must never pull focus out of a form or another terminal.
  const previouslyFocused = focusedTerminal()
  useLayoutEffect(() => {
    if (!terminalVisible || !previouslyFocused || !activeTab || !activePaneId || focusRequest) return
    if (document.activeElement !== document.body || document.getElementById(`pane-slot-${previouslyFocused}`)) return
    setFocusRequest({ tabId: activeTab.id, paneId: activePaneId, stamp: ++selectionVersion.current })
  }, [tabs])

  useEffect(() => terminal.onCloseShortcut(() => {
    const settings = document.querySelector<HTMLDialogElement>('.settings-dialog[open]')
    if (settings) return settings.close()
    if (!connected || !activePaneId || focusedTerminal() !== activePaneId) return
    if (activeSession) endSession(activeSession.id)
  }))

  function confirmClose(ids: string[], tabName?: string) {
    const targets = ids.flatMap(id => sessionById.get(id) ?? [])
    if (targets.length !== ids.length) return false
    const prompt = closePrompt(targets, families, tabName)
    return !prompt || window.confirm(prompt)
  }

  function endSession(id: string) {
    if (!confirmClose([id])) return
    void terminal.kill(id).catch(report)
  }

  function renameSession(id: string, name: string) {
    void terminal.rename(id, name).catch(report)
  }

  async function selectSession(id: string, fromTree = false) {
    const session = sessionById.get(id)
    if (!session || !connected) return
    const version = ++selectionVersion.current
    try {
      const pane = await layout.openSession(id, activeTab?.id)
      if (version !== selectionVersion.current) return
      choose(pane.tabId, pane.paneId)
      if (fromTree) workerFromTree.current = id
      if (tree) right.current?.expand()
    } catch (error) { report(error) }
  }

  async function reconnect(taskId?: string, paneId?: string) {
    if (reconnecting || connection === 'connecting') return
    const version = ++selectionVersion.current
    setReconnecting(true)
    setError('')
    try {
      if (!connected) await server.reconnect()
      if (!taskId || !activeTab || version !== selectionVersion.current) return
      // Session IDs change across server restarts. The restored pane keeps its
      // ID, and its Task can remain unbound while the CLI verifies a resume.
      const snapshot = await layout.snapshot()
      if (version !== selectionVersion.current) return
      const restored = snapshot.sessions.find(session => session.paneId === paneId &&
        session.processStatus === 'running' && (!session.taskId || session.taskId === taskId))
      const pane = restored ? await layout.openSession(restored.id, activeTab.id)
        : await layout.reconnectTask(taskId, activeTab.id)
      if (version !== selectionVersion.current) return
      choose(pane.tabId, pane.paneId)
      workerFromTree.current = pane.sessionId
    } catch (error) {
      if (version === selectionVersion.current) report(error instanceof Error && error.message.includes('Unknown terminal server method')
        ? '서버에 다시 연결했지만 이 터미널을 찾지 못했어요. 저장된 대화를 열려면 터미널 서버를 업데이트해 주세요.' : error)
    } finally { setReconnecting(false) }
  }

  async function openWorkspace(taskId: string) {
    const version = ++selectionVersion.current
    const result = await window.munni.tasks.openWorkspace(taskId)
    if (version !== selectionVersion.current) return
    setBrowsing(false)
    if (result.restored && loadPreference('rightCollapsed.' + result.tabId, null) === null) {
      savePreference('rightCollapsed.' + result.tabId, false)
    }
    setError(result.warnings.join(' '))
    choose(result.tabId)
    refresh()
  }

  const picker = connected && loaded && activeTab && activeSession?.processStatus === 'running' && !familyTask
    ? <TaskPicker key={activeSession.id} terminal={activeSession.name} initialCwd={activeSession.initialCwd} openWorkspace={openWorkspace}
        pane={{ tabId: activeTab.id, sessionId: activeSession.id, paneId: activeSession.paneId }}
        linked={refresh} />
    : undefined

  return <div className="app-shell">
    <Settings />
    {browsing && connected && <WorkspaceDialog dismiss={() => setBrowsing(false)} openWorkspace={openWorkspace} />}
    <header className={navigator.platform.startsWith('Mac') ? 'titlebar mac' : 'titlebar'}>
      <span className="window-title">{windowTitle}</span>
    </header>

    {(connectionError || error || snapshotFailed) && <div className="error-banner" role="alert">
      <span>{connectionError || error || 'Could not restore workspaces.'}</span>
      {connected && snapshotFailed ? <button className="quiet-button" onClick={() => {
        setError('')
        refresh()
      }}>Retry</button> : <IconButton icon="close" label="Dismiss error" onClick={() => {
        if (connectionError) setConnection(current => ({ ...current, error: undefined }))
        else setError('')
      }} />}
    </div>}

    {loaded && activeTab && activeSession && pairing?.filter(item => item.provider === activeSession.agent)
      .map(item => <PairPrompt key={item.code} request={item} terminal={activeSession.name} report={report}
        pane={{ tabId: activeTab.id, paneId: activeSession.paneId, sessionId: activeSession.id }} />)}

    <main className="workbench">
      <PanelGroup direction="horizontal" autoSaveId="munni.workbench">
        <Panel ref={left} id="sessions" order={1} defaultSize={sidebarSize} minSize={12} maxSize={34} collapsible
          onCollapse={() => setLeftCollapsed(true)} onExpand={() => setLeftCollapsed(false)}>
          <div className="h-full" hidden={leftCollapsed} inert={leftCollapsed}>
            <SessionsSidebar families={families} sessions={sessions} tabs={tabs} browse={() => setBrowsing(true)}
              collapse={() => left.current?.collapse()}
              active={tree ? undefined : activeSession?.id} connection={connected && !loaded ? 'connecting' : connection} activeTab={activeTab}
              creating={creating} select={id => void selectSession(id)}
              endSession={endSession} choose={choose} newWorkspace={() => void createSession('tab')}
              renameTab={(id, name) => void layout.renameTab(id, name).catch(report)}
              renameSession={renameSession}
              closeTab={id => void layout.closeTab(id).catch(report)} />
          </div>
        </Panel>
        <ResizeHandle label="Resize left sidebar" />
        <Panel id="terminal" order={2} minSize={32}>
          <section className="terminal-workspace" aria-label="Terminal workspace">
            <div className="terminal-toolbar">
              {leftCollapsed && <IconButton icon="left" label="Show left sidebar" aria-expanded={false}
                onClick={() => left.current?.expand()} />}
              {activeTab && <TerminalTabStrip key={activeTab.id} workspace={activeTab}
                select={page => choose(activeTab.id, pagePane(page, activePaneId))}>
                {(page, select, shortcut) => {
                  const panes = [...terminalPanes(page)]
                  const selected = !tree && !!activePaneId && containsPane(page, activePaneId)
                  const names = panes.map(({ sessionId }) => {
                    const session = sessionById.get(sessionId)
                    return session ? agentLabel(session, families) : 'Terminal'
                  })
                  const item = { id: pageId(page), name: terminalTabName(page, activeTab.pages.indexOf(page), sessionById, families) }
                  const target = { tabId: activeTab.id, pageId: item.id }
                  const needsUpdate = () => report('탭 이름 변경과 분할 탭 전체 종료는 터미널 서버 업데이트 후 사용할 수 있어요.')
                  return <TerminalTabButton key={item.id} ref={selected ? selectedTerminal : undefined}
                    item={item} names={names} selected={selected} connected={connected}
                    select={select} shortcut={shortcut}
                    rename={(_, name) => {
                      if (!page.page) return needsUpdate()
                      void layout.renamePage(target, name).then(() => {
                        if (/^[1-9]\d*$/.test(name)) savePreference('manualTabNumber.' + item.id, name)
                      }).catch(report)
                    }}
                    remove={() => {
                      if (panes.length === 1) return endSession(panes[0].sessionId)
                      if (!page.page) return needsUpdate()
                      const ids = panes.map(p => p.sessionId)
                      if (confirmClose(ids, item.name)) void layout.closePage(target, ids).catch(report)
                    }} />
                }}
              </TerminalTabStrip>}
              {activeTab && <>
                <IconButton icon="add" className="add-terminal" label="Add terminal to workspace"
                disabled={!connected || !loaded || creating} onClick={() => void createSession()} />
                {quickKey !== undefined && <IconButton icon="quick"
                  label={quickKey ? '빠른 세션 열기 · ' + quickKey : '빠른 세션 열기 · 전역 단축키 사용 불가'}
                  onClick={() => void window.munni.quick.open().catch(report)} />}
                <WorkspaceViewSwitch view={panelView ? 'panel' : tree ? 'tree' : 'terminal'} select={switchView} />
              </>}
              {rightCollapsed && <IconButton icon="right" label={panelView ? 'Show terminal sidebar' : 'Show right sidebar'} aria-expanded={false}
                className="show-details" onClick={() => right.current?.expand(panelView ? 26 : Math.min(30, Math.max(16, 32000 / window.innerWidth)))} />}
            </div>
            {tree && activeTab && <nav className="request-switch" aria-label="Tree 보기">
              <button aria-pressed={overview} onClick={() => showTree(true)}><Icon name="list" />전체 작업</button>
              <button aria-pressed={!overview} onClick={() => showTree(false)}><Icon name="tree" />계획 상세</button>
            </nav>}
            {tree && activeTab && (overview ? <>
              <nav className="board-tabs" aria-label="전체 작업 보기">
                {nav.canBack && <button className="board-back" onClick={returnToList}>← 뒤로</button>}
                <button aria-pressed={!repositoryMode} onClick={()=>setRepositoryMode(false)}>이슈 <b>{requests.items.length}</b></button>
                <button aria-pressed={repositoryMode} onClick={()=>setRepositoryMode(true)}>저장소 <b>{git.status || git.repos.length ? git.repos.length : '…'}</b></button>
              </nav>
              {repositoryMode ? <RepositoryChanges git={git} choice={choice} links={requests.links} choose={chooseRepo}
                origin={origin} inspect={sha=>{ chooseRepo({...choice,repoId:repo?.repoId,sha}); expandDetails() }}/> :
                <RequestOverview key={activeTab.id} view={requests} plans={plans} sessions={workspaceSessions} connected={connected}
                  openPlan={id => showTree(false, id)} expand={expandDetails} />}
            </> : topic && discussion && work?.rootId === selectedTask?.id ? <div className="workspace-empty discussion-empty">
              <Icon name="tree" size={26} /><h2>아직 구현 계획을 등록하지 않았어요</h2>
              <p>Context에서 논의한 내용을 확인하세요. 계획을 등록하면 작업자별 구현 순서가 여기에 표시돼요.</p>
              <button className="text-action" onClick={() => openMap(topic.id)}>논의 흐름 전체 보기 ↗</button>
              <button className="text-action" onClick={() => switchView('terminal')}>대화로 돌아가기</button>
            </div> : work ? <TreeView key={selectionKey} tabId={activeTab.id} workspace={activeTab} connected={connected && loaded}
              reconnect={reconnect} resumableTasks={resumableTasks} reconnecting={reconnecting || connection === 'connecting' || (connected && !loaded)}
              work={work} sessions={sessions} planned={planned} devStatus={dev.label} selected={integration || phase || group || devSelected ? inspectedId! : selectedTask?.id ?? work.rootId}
              plan={treePlan?.plan} delivered={delivered} viewPlan={id => { setPlanOpen(n => n + 1); inspect(id); switchView('panel') }}
              inspect={inspect} open={id => void selectSession(id, true)} /> :
              <div className="workspace-empty task-recovery">
                <span className="empty-mark"><Icon name="tree" size={26} /></span>
                <h1>{linked ? 'Loading task tree…' : 'No task linked'}</h1>
                {picker ?? <p>{linked ? 'Waiting for workspace data.' : 'Select a running terminal to link a task.'}</p>}
                <button className="text-action" onClick={() => choose(activeTab.id, activePaneId)}>Return to terminal</button>
              </div>)}
            <div ref={centerSlot} className="workspace-slot center-slot" hidden={tree} inert={tree} />
          </section>
        </Panel>
        <ResizeHandle label={panelView ? 'Resize terminal sidebar' : 'Resize right sidebar'} />
        <Panel ref={right} id="details" order={3} defaultSize={0} minSize={16} maxSize={34} collapsible
          onCollapse={() => rememberSide(true)} onExpand={() => rememberSide(false)}>
          <div className="side-workspace" hidden={rightCollapsed} inert={rightCollapsed}>
            {panelView && <div className="section-bar">
              <h2 className="region-heading">terminal · {activeSession && agentLabel(activeSession, families)}</h2>
              <IconButton icon="right" label="Hide terminal sidebar" aria-expanded={true}
                onClick={() => right.current?.collapse()} />
            </div>}
            <div ref={rightSlot} className="workspace-slot side-slot" />
          </div>
        </Panel>
      </PanelGroup>
      <Surface slot={panelView ? rightSlot : centerSlot}>
        <div className="terminal-stage" hidden={!terminalVisible} inert={!terminalVisible}>
          {!activeTab && !loaded && <div className="workspace-empty" role="status">
            <p>{connection === 'disconnected' ? 'The local terminal server is unavailable.'
              : snapshotFailed ? 'Could not restore workspaces.' : 'Restoring terminals…'}</p>
          </div>}
          {!activeTab && loaded && <div className="workspace-empty">
            <span className="empty-mark"><Icon name="terminal" size={26} /></span>
            <h1>No workspace open</h1>
            <p>{connected
              ? 'Create a workspace or select a running agent.'
              : 'The local terminal server is unavailable.'}</p>
            <button type="button" className="primary-button" disabled={!connected || creating}
              onClick={() => void createSession('tab')}><Icon name="add" />New workspace</button>
            {connected && <button type="button" className="text-action" onClick={() => setBrowsing(true)}>
              <Icon name="list" /> Saved workspaces
            </button>}
          </div>}
          {mountedTabs.map(tab => {
            const visible = terminalVisible && tab.id === activeTab?.id
            const selected = activePane(tab, selection)
            return <div key={tab.id} className="tab-content" hidden={!visible} inert={!visible}>
              {tab.pages.map(page => {
                const shown = !!selected && containsPane(page, selected)
                return <div key={page.page?.id ?? page.id} className="tab-content" hidden={!shown} inert={!shown}>
                  <PaneLayout pane={page} />
                </div>
              })}
            </div>
          })}
          {mountedTabs.flatMap(tab => {
            const selected = activePane(tab, selection)
            return tab.pages.flatMap(page => {
              const visible = terminalVisible && tab.id === activeTab?.id && !!selected && containsPane(page, selected)
              if (!visible && !hasFrame) return []
              return Array.from(terminalPanes(page), ({ id, sessionId }) => {
                const session = sessionById.get(sessionId)
                return <TerminalView mapTerminal={!!mapOpen && visible && selected === id}
                  discussionLink={topic && visible && activeSession?.id === sessionId && !mapOpen &&
                    <div className="discussion-link">이 대화의 가지
                      <button type="button" className="text-action" onClick={() => {
                        reading.choose(topic.id)
                        if (!panelView) right.current?.expand()
                      }}>{topic.caption || topic.title} ↗</button>
                    </div>}
                  quoteRef={mapOpen && visible && selected === id ? quote : undefined} modeRequest={modeRequest?.paneId === id ? modeRequest : undefined} tabId={tab.id} key={sessionId} paneId={id} id={sessionId} session={session}
                  report={report}
                  splitLabel={page.kind === 'split' && session ? agentLabel(session, families) : undefined}
                  onSplit={direction => void createSession({ paneId: id, direction })}
                  active={selected === id} visible={visible} connected={connected && loaded}
                  onFirstFrame={hasFrame ? undefined : onFirstFrame}
                  focusRequest={focusRequest?.tabId === tab.id && (!focusRequest.paneId || focusRequest.paneId === id)
                    ? focusRequest.stamp : undefined}
                  onFocused={clearFocus}
                  onSelect={() => {
                    if (selected === id) return
                    // Focusing a split changes the input destination, not the inspected plan.
                    if (treeContext && work) setPlanTarget({ tabId: tab.id, id: work.rootId })
                    focusPane(tab.id, id)
                  }}
                  onClose={() => endSession(sessionId)} />
              })
            })
          })}
        </div>
      </Surface>
      <Surface slot={panelView ? centerSlot : rightSlot}>
        <DiscussionBrowse.Provider value={reading}>
        {mapOpen && <DiscussionMap tree={discussion} key={discussion.taskId} initial={map.initial}
          close={() => switchView(map.from)}
          quote={text => map.sessionId === activeSession?.id && !!taskId && families.get(taskId)?.rootId === discussion.taskId && !rightCollapsed &&
            !!quote.current?.(text)} />}
        <Activity mode={mapOpen ? 'hidden' : 'visible'}>
        {overview && activeTab && repositoryMode ? <RepositoryDetails tabId={activeTab.id} canBack={nav.canBack} repo={repo} choice={choice} links={requests.links}
          origin={origin} attention={attention} centered={panelView} back={returnToList} collapse={()=>right.current?.collapse()}/> :
          overview && activeTab ? <RequestDetails commit={openCommit} back={returnToList} attention={attention} view={requests} centered={panelView} collapse={() => right.current?.collapse()}
          terminal={id => void selectSession(id)} sessions={workspaceSessions} plan={id => showTree(false, id)}
          create={async (session, title, turnId) => {
            const pane = { tabId: activeTab.id, sessionId: session.id, paneId: session.paneId }
            try {
              await window.munni.tasks.create(pane, title, session.agentCwd ?? session.initialCwd, turnId)
              refresh()
              showTree(false, (await window.munni.layout.snapshot()).sessions.find(s => s.id === session.id)?.taskId)
            } catch (error) { report(error) }
          }} /> : <DetailSidebar attention={attention} key={detailKey + '.' + selectedTask?.id + '.' + !!phase + '.' + planOpen} preference={detailKey} work={work} node={selectedTask}
          expandDiscussion={openMap} showPanel={() => switchView('panel')}
          openDev={work && activeTab ? () => {
            switchView('tree')
            showTree(false, work.rootId)
            inspect('dev:' + work.rootId)
          } : undefined}
          treePlan={treePlan} phase={phase} group={group} devPanel={dev.panel}
          planNavigation={index >= 0 && work ? { order, index, inspect: id => {
            treeFeedback(work, treePlan?.plan).acknowledge(id)
            inspect(id)
          } } : undefined}
          centered={panelView} collapse={() => right.current?.collapse()} picker={!tree && detailsVisible ? picker : undefined}
          workspaceSessions={workspaceSessions} sessions={sessions} tree={treeContext} integration={integration} open={id => void selectSession(id)}
          activeSession={activeSession} workspaceId={activeTab?.id} visible={detailsVisible} connected={connected} />}
        </Activity>
        </DiscussionBrowse.Provider>
      </Surface>
    </main>

    {!connected && <footer className="status-bar">
      <span className="status-connection" role="status">
        <span className={`status-dot ${connection}`} />
        {statusLabels[connection]}
      </span>
      {connection === 'disconnected' && <button type="button" className="status-retry" disabled={reconnecting}
        onClick={() => void reconnect()}>Reconnect</button>}
    </footer>}
  </div>
}
