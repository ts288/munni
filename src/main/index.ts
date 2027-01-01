import { QuickPlacement, QuickPreferences } from './quick-settings'
import { Chat } from './chat'
import type { ChatView, ChatEdit, ChatResponse, QuickSettings, QuickTarget, RequestTarget } from '../shared/quick'
import type { BoardChange } from '../shared/requests'
import { Screens, type Display } from './screens'
import type { PageTarget, PaneLink, PaneSplit, TerminalInput } from '../shared/types'
import { createLinkedTask, linkTask } from '../shared/task-link'
import { Worktrees } from './git'
import type { PlanReview, PlanTarget, TestRemoval } from '../shared/plan'
import type { DevInput } from '../shared/dev'
import { DevBuilds } from './dev-builds'
import { DevManager } from './dev'
import { runDev } from './plan-dev'
import { withLocalDev } from '../runtime/dev-link'
import { removePlanTest } from './plan-tests'
import { dataDirectory } from '../runtime/paths'
import type { WorkerExecution } from '../shared/worker-execution'
import { WorkerChoices } from '../runtime/worker-choices'
import { WorkspaceGit } from './workspace-git'
import type { GitTarget } from '../shared/git'
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, MenuItem, nativeTheme, net, Notification, protocol, screen, shell } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ServerClient } from './server-client'
import { serverSettings } from './server-settings'
import { CodexIntegration } from './codex-integration'
import { notificationLaunch, TerminalNotifications } from './notifications'

const renderer = join(__dirname, '../../renderer')
const rendererUrl = 'munni://workspace/index.html'
protocol.registerSchemesAsPrivileged([
  { scheme: 'munni', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
])
const isMac = process.platform === 'darwin'
// Keep the previous profile and saved renderer preferences on case-sensitive volumes.
const profile = join(app.getPath('appData'), 'munni')
if (app.isPackaged && existsSync(profile)) {
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
}
let window: BrowserWindow | undefined
let quick: BrowserWindow | undefined
let finishQuickFocus: ((restore: boolean) => void) | undefined
const quickPreferences = new QuickPreferences(join(app.getPath('userData'), 'quick-settings.json'))
const quickPlacement = new QuickPlacement()
let quickShortcut = ''
let pendingPane: string | undefined
let pendingRequestPane: string | undefined
const watchingLayout = new Set<Display>()

// Enabling the rule always requires a native prompt, even when requested by Settings.
const codex = new CodexIntegration(app.getPath('userData'), () => {
  const options: Electron.MessageBoxSyncOptions = {
    type: 'question', title: 'Codex 연동',
    message: 'Codex가 모든 munni 명령을 승인 없이 실행하도록 허용할까요?',
    detail: [
      '이 계정의 모든 Codex 워크스페이스에 적용돼요. Codex가 다른 터미널의 출력을 읽고 명령을 실행하거나, 세션을 종료하고 Task를 삭제할 수 있어요.',
      '설정에서 언제든 변경할 수 있어요. 이미 실행 중인 Codex는 다시 시작해야 적용돼요.',
    ].join('\n\n'),
    buttons: ['허용하기', '나중에'], defaultId: 1, cancelId: 1, noLink: true,
  }
  return (window ? dialog.showMessageBoxSync(window, options) : dialog.showMessageBoxSync(options)) === 0
})

async function confirmDevDeployment(project: string, warnings: string[]) {
  if (!window || window.isDestroyed()) return false
  const rows = warnings.slice(0, 5)
  if (warnings.length > rows.length) rows.push('외 ' + (warnings.length - rows.length) + '건')
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning', title: 'Dev 환경 배포',
    message: '아직 통과하지 않은 테스트가 있어요. 그래도 배포할까요?',
    detail: [project + ' · 통과하지 않은 테스트 ' + warnings.length + '건', ...rows,
      '', '배포해도 테스트 결과는 그대로 남아요.'].join('\n'),
    buttons: ['그래도 배포하기', '취소'], defaultId: 1, cancelId: 1, noLink: true,
  })
  return response === 0
}

function focusNotificationPane() {
  // The server only broadcasts layout.focus to subscribed renderers.
  if (!pendingPane || !window || !rendererReady || !watchingLayout.has('main')) return
  const paneId = pendingPane
  pendingPane = undefined
  if (pendingRequestPane === paneId) window.webContents.send('chat:reveal', { paneId, terminal: true })
  pendingRequestPane = undefined
  void client.request('pane.focus', { paneId, reopen: true }).then(focused => {
    if (!focused) publish('settings:notification-error', '알림을 보낸 터미널이 종료되어 이동할 수 없어요.')
  }).catch(error => {
    console.warn('Could not focus the notification terminal', error)
    if (!watchingLayout.has('main')) pendingPane ??= paneId
    else publish('settings:notification-error', '알림을 보낸 터미널로 이동하지 못했어요.')
  })
}

function publish(channel: string, value?: unknown) {
  if (window && !window.isDestroyed()) window.webContents.send(channel, value)
  if (quick && !quick.isDestroyed() && (channel === 'server:status' || channel === 'terminal:changed' || channel === 'chat:predicting')) {
    quick.webContents.send(channel, value)
  }
}

const notifications = new TerminalNotifications(Notification, paneId => {
  if (paneId) pendingPane = paneId
  activateWindow()
  if (isMac) app.focus({ steal: true })
  focusNotificationPane()
}, message => {
  console.error(message)
  publish('settings:notification-error', message)
})

let builds: DevBuilds | undefined
// Only a server newly launched by the desktop inherits this default.
// Connecting to an existing terminal server must not restart its PTYs.
process.env.MUNNI_CODEX_MANAGED ??= '1'
const client = new ServerClient(
  status => {
    if (status.status === 'disconnected') {
      chat.revoke(false)
      watchingLayout.clear()
      screens.clear()
    }
    if (status.status === 'connected') builds?.schedule()
    publish('server:status', status)
  },
  event => {
    if (event.event === 'quick.changed') chat.historyChanged(event.sessionId)
    else if (event.event === 'session.output') screens.output(event)
    else {
      if (['task.changed', 'work.changed', 'plan.changed'].includes(event.event)) builds?.schedule()
      if (event.event === 'session.removed' || event.event === 'session.exited') chat.remove(event.sessionId)
      if (event.event === 'task.changed' || event.event === 'work.changed' || event.event === 'plan.changed') {
        chat.workChanged(event.event === 'task.changed' ? undefined : event.taskId)
      }
      notifications.receive(event)
      if (event.event !== 'shell.state') publish('terminal:changed', event)
    }
  },
)

function chatWindow(display: Display) { return display === 'main' ? window : quick }
const chat = new Chat(client, () => quickPreferences.value,
  display => !!chatWindow(display)?.isFocused(), (display,id) => {
    const target = chatWindow(display)
    if (target && !target.isDestroyed()) target.webContents.send('quick:changed',id)
  }, running => publish('chat:predicting', running))

const screens = new Screens(client, id => publish('terminal:dirty', id))

// Only explicitly shared endpoints are available in the quick window.
function shared<Args extends unknown[]>(channel: string, action: (display: Display, ...args: Args) => unknown) {
  ipcMain.handle(channel, (event, ...args) => {
    const frame = event.senderFrame
    const display = event.sender === window?.webContents ? 'main' : event.sender === quick?.webContents ? 'quick' : undefined
    if (!display || frame?.url !== rendererUrl || frame.parent !== null) {
      throw new Error('Unauthorized Munni IPC sender')
    }
    return action(display, ...args as Args)
  })
}

function handle<Args extends unknown[]>(channel: string, action: (...args: Args) => unknown) {
  shared<Args>(channel, (display, ...args) => {
    if (display !== 'main') throw new Error('Unauthorized Munni IPC sender')
    return action(...args)
  })
}

let pendingSettings = false
let rendererReady = false
function showSettings() {
  if (!window || !rendererReady) {
    pendingSettings = true
    activateWindow()
    return
  }
  if (window.isMinimized()) window.restore()
  if (!window.isVisible()) window.show()
  quick?.setAlwaysOnTop(false)
  window.focus()
  publish('settings:open', { ...serverSettings(client.status), quick: quickPreferences.value, notification: notifications.status, codex: codex.status() })
}

function installMenu() {
  const menu = isMac ? Menu.buildFromTemplate([
    { role: 'appMenu' },
    {
      label: 'File',
      submenu: [{ label: quickMenuTitle(), click: openQuick }, { type: 'separator' }, {
        label: 'Close Terminal',
        accelerator: 'Command+W',
        click: () => quick?.isFocused() ? quick.close() : publish('terminal:close-shortcut'),
      }],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]) : Menu.getApplicationMenu()
  // Keep the native application menu on macOS and the default File menu on Linux.
  const submenu = menu?.items[0]?.submenu
  if (!menu || !submenu) return
  const settings = new MenuItem({ label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: showSettings })
  const position = isMac ? 1 : 0
  submenu.insert(position, settings)
  if (!isMac) {
    submenu.insert(position + 1, new MenuItem({ label: quickMenuTitle(), click: openQuick }))
    submenu.insert(position + 2, new MenuItem({ type: 'separator' }))
  }
  Menu.setApplicationMenu(menu)
}

function quickMenuTitle() {
  return quickShortcut ? '빠른 세션 열기    ' + quickShortcut : '빠른 세션 열기'
}

const preferences = {
  preload: join(__dirname, '../preload/index.js'),
  contextIsolation: true, nodeIntegration: false, sandbox: true,
}

function bindWindow(target: BrowserWindow, display: Display) {
  target.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  target.webContents.on('will-navigate', event => event.preventDefault())
  target.on('focus', () => { screens.focus(display); chat.focus(display,true) })
  target.on('blur', () => chat.blur(display))
  const release = () => {
    if (display === 'main') rendererReady = false
    chat.release(display)
    screens.clear(display)
    if (watchingLayout.delete(display) && !watchingLayout.size && client.status.status === 'connected') {
      void client.request('layout.snapshot', { watch: false }).catch(() => {})
    }
  }
  target.webContents.on('did-start-loading', release)
  target.webContents.on('render-process-gone', release)
  target.on('closed', release)
}

function rememberQuick(panel: BrowserWindow) {
  const bounds = panel.getNormalBounds()
  quickPlacement.remember(bounds, screen.getDisplayMatching(bounds).id)
}

function quickBounds(area: Electron.Rectangle) {
  return quickPlacement.bounds(area, quickPreferences.value.position, screen.getAllDisplays())
}

function placeQuick(panel: BrowserWindow, area: Electron.Rectangle) {
  const bounds = quickBounds(area)
  panel.setMinimumSize(Math.min(340, bounds.width), Math.min(260, bounds.height))
  panel.setBounds(bounds)
}

function endQuickFocus(restore: boolean) {
  finishQuickFocus?.(restore)
  finishQuickFocus = undefined
}

function openQuick() {
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  if (client.status.status !== 'connected') void client.connect(true).catch(console.error)
  // Showing a panel also unhides windows hidden as a group by Cmd+H.
  // Keep the workbench ordered out until the user explicitly opens it.
  if (isMac && app.isHidden() && window && !window.isMinimized()) window.hide()
  if (quick) {
    rememberQuick(quick)
    if (quick.isMinimized()) quick.restore()
    placeQuick(quick, area)
    quick.webContents.send('quick:open')
    quick.show()
    quick.focus()
    return
  }
  const bounds = quickBounds(area)
  const panel = quick = new BrowserWindow({
    title: 'Munni · 빠른 세션', ...bounds, minWidth: Math.min(340, bounds.width), minHeight: Math.min(260, bounds.height),
    show: false, alwaysOnTop: true, frame: false, autoHideMenuBar: true,
    // A nonactivating macOS panel can take key focus without bringing the
    // workbench app forward when invoked over another application.
    ...(isMac ? { type: 'panel', vibrancy: 'popover' as const, visualEffectState: 'active' as const,
      roundedCorners: true, backgroundColor: '#00000000' } :
      { backgroundColor: nativeTheme.shouldUseDarkColors ? '#222222' : '#fafafa' }),
    webPreferences: { ...preferences, additionalArguments: ['--munni-quick-window'] },
  })
  bindWindow(panel, 'quick')
  panel.on('focus', () => { if (!panel.isAlwaysOnTop()) panel.setAlwaysOnTop(true) })
  if (isMac) {
    const focus: { track(): (restore: boolean) => void } = require('./quick-focus.node')
    finishQuickFocus = focus.track()
    panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  }
  // Renderer window.close() can skip the native close event. Capture the
  // geometry while the panel still exists, including moves without a resize.
  panel.on('move', () => rememberQuick(panel))
  panel.on('resize', () => rememberQuick(panel))
  // Escape, the close button and Cmd+W all finish here, including when a
  // click activated the app before the renderer could handle it.
  panel.once('closed', () => {
    quick = undefined
    endQuickFocus(!window?.isFocused())
  })
  panel.once('ready-to-show', () => {
    panel.show()
    panel.focus()
  })
  void panel.loadURL(rendererUrl).catch(error => {
    console.error('Could not open quick session', error)
    if (!panel.isDestroyed()) panel.close()
  })
}

function createWindow() {
  // Start reconnecting while Electron loads the renderer, including a Dock
  // reopen after the last window was closed.
  void client.connect(true).catch(error => console.error(error))
  window = new BrowserWindow({
    show: false,
    width: 1320, height: 820, minWidth: 680, minHeight: 440,
    backgroundColor: '#282c34', autoHideMenuBar: true,
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    trafficLightPosition: isMac ? { x: 14, y: 7 } : undefined,
    webPreferences: preferences,
  })
  const currentWindow = window
  // Normally the renderer shows the window as soon as the selected terminal
  // has painted. Never leave the app invisible if startup is slow or fails.
  const fallback = setTimeout(() => {
    if (!currentWindow.isDestroyed()) currentWindow.show()
  }, 1200)
  currentWindow.once('show', () => clearTimeout(fallback))
  currentWindow.once('closed', () => clearTimeout(fallback))
  if (isMac) {
    // Keep window shortcuts available while the terminal owns keyboard focus.
    currentWindow.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !input.meta || input.control || input.alt || input.shift) return
      const key = input.key.toLowerCase()
      if (key === 'q') {
        event.preventDefault()
        app.quit()
      } else if (key === ',') {
        event.preventDefault()
        if (!input.isAutoRepeat) showSettings()
      } else if (key === 'w') {
        event.preventDefault()
        if (!input.isAutoRepeat) publish('terminal:close-shortcut')
      }
    })
  }
  bindWindow(window, 'main')
  window.on('closed', () => { window = undefined })
  void window.loadURL(rendererUrl).catch(error => console.error('Could not load Munni:', error))
}

function activateWindow() {
  if (!app.isReady()) return
  if (!window) return createWindow()
  if (client.status.status !== 'connected') void client.connect(true).catch(error => console.error(error))
  if (window.isMinimized()) window.restore()
  if (rendererReady && !window.isVisible()) window.show()
  window.focus()
}

function start(launchInfo?: unknown) {
  // macOS supplies the clicked notification at ready. Pass only its ID to
  // the primary process before the duplicate exits, without opening a window.
  const launch = notificationLaunch(launchInfo)
  if (!app.requestSingleInstanceLock(launch ?? {})) return app.quit()
  app.on('second-instance', (_event, _argv, _cwd, info) => {
    if (!notifications.openLaunch(info)) activateWindow()
  })
  app.on('before-quit', () => { chat.dispose(); client.dispose() })
  app.on('window-all-closed', () => { if (!isMac) app.quit() })
  void app.whenReady().then(() => {
    protocol.handle('munni', request => {
      const url = new URL(request.url)
      const asset = url.pathname
      if (request.method !== 'GET' || url.host !== 'workspace' ||
          (asset !== '/index.html' && !/^\/assets\/[\w.-]+\.(js|css|ttf)$/.test(asset))) {
        return new Response(null, { status: 404 })
      }
      return net.fetch(pathToFileURL(join(renderer, asset)).href)
    })
    const worktrees = new Worktrees(client, join(app.getPath('userData'), 'git-worktrees.json'))
    const workspaceGit = new WorkspaceGit(worktrees)
    handle<[string, string, string]>('git:inclusion', async (tabId, repoId, sha) => {
      const board = await client.request('requests.show', { tabId })
      if (!board.commitLinks?.some(l => l.repoId === repoId && l.sha === sha)) return []
      return workspaceGit.inclusion(tabId, repoId, sha)
    })
    handle<[string, string?]>('git:workspace', (tabId, remoteRepoId) => workspaceGit.read(tabId, remoteRepoId))
    handle<[GitTarget, number]>('git:read', (target, limit) => worktrees.read(target, limit))
    handle<[GitTarget, boolean]>('git:connect', (target, reset) => worktrees.connect(target, reset === true ? undefined : async () => {
      if (!window) return
      const selection = await dialog.showOpenDialog(window, {
        title: 'Connect local Git worktree', buttonLabel: 'Connect', properties: ['openDirectory'],
      })
      if (!selection.canceled) return selection.filePaths[0]
    }))
    handle('quick:open', openQuick)
    shared('quick:shortcut', () => quickShortcut)
    shared('quick:reveal', async (display, paneId?: string, terminal?: boolean) => {
      if (display !== 'quick' || (paneId !== undefined && typeof paneId !== 'string')) throw new Error('Invalid quick session')
      if (paneId) {
        const snapshot = await client.request('layout.snapshot', {})
        if (!snapshot.sessions.some(s => s.paneId === paneId && s.quick)) throw new Error('Invalid quick target')
        window?.webContents.send('chat:reveal',{ paneId, terminal: terminal === true })
      }
      endQuickFocus(false)
      pendingPane = paneId
      activateWindow()
      // Unlike dismissing the nonactivating panel, an explicit reveal
      // should leave keyboard focus in the main app after the panel closes.
      if (isMac) app.focus({ steal: true })
      focusNotificationPane()
    })
    shared('server:status', () => client.status)
    handle<[QuickSettings]>('settings:quick', input => {
      const previous = quickPreferences.value
      const settings = quickPreferences.save(input)
      if (settings.prediction !== previous.prediction || settings.shareDraft !== previous.shareDraft) {
        chat.revoke()
        if (settings.position === previous.position) return settings
      }
      // An agent-only change leaves the window alone. Re-selecting the
      // current position intentionally snaps a dragged window back to it.
      if (settings.agent !== previous.agent && settings.position === previous.position) return settings
      if (quick) rememberQuick(quick)
      quickPlacement.usePreset()
      if (quick) placeQuick(quick, screen.getDisplayMatching(quick.getBounds()).workArea)
      return settings
    })
    handle('settings:codex', (enabled: boolean) => codex.setEnabled(enabled))
    handle('settings:test-notification', kind => notifications.test(kind))
    handle('settings:theme', (theme: unknown) => {
      if (theme !== 'light' && theme !== 'dark') throw new Error('Unknown theme')
      nativeTheme.themeSource = theme
      window?.setBackgroundColor(theme === 'light' ? '#f0edec' : '#282c34')
    })
    handle('workbench:ready', () => {
      rendererReady = true
      if (window && !window.isVisible() && !window.isMinimized()) window.show()
      if (pendingSettings) {
        pendingSettings = false
        showSettings()
      }
      focusNotificationPane()
      return app.isPackaged ? app.getName() : undefined
    })
    shared('server:reconnect', () => client.connect(true))
    shared('layout:snapshot', async (display, watch) => {
      if (watch === true) watchingLayout.add(display)
      const snapshot = await client.request('layout.snapshot', { watch: watch === true ? true : undefined })
      if (watch === true && display === 'main') focusNotificationPane()
      return snapshot
    })
    handle<[PaneLink, string]>('layout:pair', (link, code) => client.request('agent.accept', { link, code }))
    handle<[string?]>('layout:create-tab', taskId => client.request('tab.create', { taskId }))
    handle<[string]>('layout:add-page', tabId => client.request('tab.addPage', { tabId }))
    shared<[ChatView?]>('chat:view', (display, view) => chat.view(display,view))
    shared('chat:predicting', () => chat.predicting)
    shared<[ChatView,boolean?]>('chat:read', (display, view, recover) => chat.read(display,view,recover))
    shared<[ChatEdit]>('chat:edit', (display, edit) => chat.edit(display,edit))
    shared<[ChatEdit]>('chat:send', (display, edit) => chat.send(display,edit))
    shared<[ChatEdit,number]>('chat:stop', (display, edit, version) => chat.stop(display,edit,version))
    shared<[ChatResponse]>('chat:respond', (display, input) => chat.respond(display, input))
    shared<[RequestTarget]>('chat:requestPane', async (display, input) => {
      const paneId = await chat.requestPane(display, input)
      if (display === 'quick') endQuickFocus(false)
      pendingPane = pendingRequestPane = paneId
      activateWindow()
      if (isMac) app.focus({ steal: true })
      focusNotificationPane()
    })
    shared<[ChatView,string,string]>('chat:presented', (display,view,token,version) => chat.presented(display,view,token,version))
    handle<[QuickTarget & {taskId:string}]>('chat:summary', input => chat.summary(input).catch(() => null))
    shared<[string]>('quick:create', (display, tabId) => {
      if (display !== 'quick') throw new Error('Invalid quick window')
      // layout.changed adds the tab in the background. Only quick:reveal
      // should move the workbench to the quick conversation.
      return client.request('quick.create', { tabId, agent: quickPreferences.value.agent })
    })
    handle<[PageTarget, string]>('layout:rename-page', (target, name) => client.request('page.rename', {
      ...target, name,
    }))
    handle<[PageTarget, string[]]>('layout:close-page', (target, sessionIds) => client.request('page.close', {
      ...target, sessionIds,
    }))
    handle<[PaneSplit]>('layout:split-pane', input => client.request('pane.split', input))
    handle<[string, string?]>('layout:open-session', (sessionId, tabId) => client.request('layout.openSession', {
      sessionId, tabId,
    }))
    handle<[string, string]>('layout:reconnect-task', (taskId, tabId) => client.request('layout.reconnectTask', {
      taskId, tabId,
    }))
    handle<[string, string]>('layout:rename-tab', (tabId, name) => client.request('tab.rename', { tabId, name }))
    handle<[string]>('layout:close-tab', tabId => client.request('tab.close', { tabId }))
    handle<[string]>('requests:show', async tabId => {
      try { return await client.request('requests.show', { tabId }) }
      catch (error) {
        // The last terminal can exit between a turn's final notification and this refresh.
        if (error instanceof Error && error.message === 'Workspace no longer exists') return undefined
        throw error
      }
    })
    handle<[BoardChange]>('requests:change', change => client.request('requests.change', change))
    handle<[string,number?]>('work:show', (taskId,before) => client.request('work.show', { taskId,before }))
    handle<[string, number]>('work:evidence', (taskId, seq) => client.request('work.evidence', { taskId, seq }))
    const choices = new WorkerChoices(dataDirectory())
    const dev = new DevManager(dataDirectory())
    const queue = builds = new DevBuilds(client.request.bind(client), dev, ({ taskId, revision }) =>
      publish('terminal:changed', { event: 'plan.changed', taskId, revision }))
    if (client.status.status === 'connected') queue.schedule()
    handle<[DevInput]>('plan:dev', input => input.action === 'build' ? queue.build(input)
      : runDev(client.request.bind(client), dev, input, confirmDevDeployment))
    handle<[PlanTarget & { body: string }]>('plan:devFix', input => client.request('plan.devFix', input))
    handle<[string]>('plan:choices', taskId => choices.read(taskId))
    handle<[string, string, WorkerExecution | null]>('plan:choose', (taskId, key, value) => choices.set(taskId, key, value))
    handle<[PlanReview]>('plan:review', request => client.request('plan.review', request))
    handle<[PlanReview[]]>('plan:revise', async requests => {
      try { return await client.request('plan.revise', requests) }
      catch (error) {
        // A compatible older server can deliver one plan's comments safely.
        if (requests.length !== 1 || !(error instanceof Error) || error.message !== 'Unknown terminal server method') throw error
        return client.request('plan.review', requests[0])
      }
    })
    // An older, protocol-compatible daemon cannot prepare or dispatch a plan.
    handle<[PlanTarget]>('plan:implement', request => queue.implement(request))
    handle<[TestRemoval]>('plan:removeTest', request => removePlanTest(client.request.bind(client), request))
    handle<[string]>('plan:show', async taskId => withLocalDev(dataDirectory(), await client.request('plan.show', { taskId })))
    handle('task:list', async () => {
      try { return await client.request('workspace.list', undefined) }
      catch (error) {
        // An older compatible server can stay up until its live work is done.
        if (!(error instanceof Error) || error.message !== 'Unknown terminal server method') throw error
        const tabs = await client.request('tab.list', {})
        return (await client.request('task.list', {})).filter(t => !t.parentTaskId)
          .map(({ id, title, projectId, effectiveWorkingDirectory, updatedAt, parentTaskId, status }) => ({
            id, title, projectId, effectiveWorkingDirectory, updatedAt, parentTaskId, status,
            openTabId: tabs.find(tab => tab.panes.some(p => p.taskId === id))?.tabId,
          })).sort((a, b) => b.updatedAt - a.updatedAt)
      }
    })
    handle<[string]>('task:openWorkspace', async taskId => {
      try { return await client.request('workspace.open', { taskId }) }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'Unknown terminal server method') throw error
        const [open] = await client.request('tab.list', { taskId })
        if (!open) throw error
        return { tabId: open.tabId, restored: false, warnings: [] }
      }
    })
    handle<[PaneLink, string]>('task:link', (link, taskId) => linkTask(client.request.bind(client), link, taskId))
    handle<[PaneLink, string, string, string?]>('task:create', async (link, title, projectId, requestId) => {
      await createLinkedTask(client.request.bind(client), link, {
        title, projectId, requestId,
      })
    })
    handle<[string]>('task:get', async taskId => {
      const { id, title, effectiveWorkingDirectory } = await client.request('task.get', { taskId })
      return { id, title, effectiveWorkingDirectory }
    })
    shared<[string, number]>('terminal:seen', (_, id, version) => client.request('agent.seen', { sessionId: id, version }))
    handle<[string]>('terminal:attach', (id) => screens.attach(id))
    handle<[string]>('terminal:detach', (id) => screens.detach(id))
    handle<[string]>('terminal:frame', (id) => screens.frame(id))
    handle<[string, string]>('terminal:open-link', async (id, href) => {
      const link = await screens.link(id, href)
      if ('url' in link) return shell.openExternal(link.url)
      const error = await shell.openPath(link.file)
      if (error) throw new Error(error)
    })
    handle<[string, TerminalInput]>('terminal:input', (id, input) => screens.input(id, input))
    handle<[string, number, number, number, number]>('terminal:resize', (id, cols, rows, width, height) =>
      screens.resize(id, cols, rows, width, height))
    handle<[string, string]>('terminal:rename', (id, name) => client.request('session.rename', { sessionId: id, name }))
    handle<[string]>('terminal:kill', id => client.request('session.kill', { sessionId: id }))
    handle('clipboard:read', () => clipboard.readText())
    handle('clipboard:copy', (text) => {
      if (typeof text !== 'string') throw new Error('Expected clipboard text')
      clipboard.writeText(text)
    })
    try { codex.offerOnStartup() }
    catch (error) {
      dialog.showErrorBox('Codex 연동을 설정하지 못했어요', (error as Error).message + '\n설정에서 다시 시도할 수 있어요.')
    }
    const accelerator = 'CommandOrControl+Shift+Space'
    if (globalShortcut.register(accelerator, openQuick)) {
      quickShortcut = isMac ? '⌘⇧Space' : 'Ctrl+Shift+Space'
      app.once('will-quit', () => globalShortcut.unregister(accelerator))
    }
    installMenu()
    if (isMac) app.on('activate', activateWindow)
    nativeTheme.themeSource = 'dark'
    createWindow()
    if (launch) notifications.openLaunch(launch)
    if (isMac && app.isPackaged) void notifications.restore()
  })
}

if (isMac) app.once('ready', (_event, launchInfo) => start(launchInfo))
else start()
