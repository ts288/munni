import { Screens } from './screens'
import type { PageTarget, PaneLink, PaneSplit, TerminalInput } from '../shared/types'
import { createLinkedTask, linkTask } from '../shared/task-link'
import { Worktrees } from './git'
import type { PlanReview, PlanTarget, TestRemoval } from '../shared/plan'
import type { DevInput } from '../shared/dev'
import { DevManager } from './dev'
import { runDev } from './plan-dev'
import { withLocalDev } from '../runtime/dev-link'
import { removePlanTest } from './plan-tests'
import { dataDirectory } from '../runtime/paths'
import type { WorkerExecution } from '../shared/worker-execution'
import { WorkerChoices } from '../runtime/worker-choices'
import type { GitTarget } from '../shared/git'
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, MenuItem, nativeTheme, net, Notification, protocol, shell } from 'electron'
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
let pendingPane: string | undefined
let watchingLayout = false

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
  if (!pendingPane || !window || !rendererReady || !watchingLayout) return
  const paneId = pendingPane
  pendingPane = undefined
  void client.request('pane.focus', { paneId, reopen: true }).then(focused => {
    if (!focused) publish('settings:notification-error', '알림을 보낸 터미널이 종료되어 이동할 수 없어요.')
  }).catch(error => {
    console.warn('Could not focus the notification terminal', error)
    if (!watchingLayout) pendingPane ??= paneId
    else publish('settings:notification-error', '알림을 보낸 터미널로 이동하지 못했어요.')
  })
}

function publish(channel: string, value?: unknown) {
  if (window && !window.isDestroyed()) window.webContents.send(channel, value)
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

const client = new ServerClient(
  status => {
    if (status.status === 'disconnected') {
      watchingLayout = false
      screens.clear()
    }
    publish('server:status', status)
  },
  event => {
    if (event.event === 'session.output') screens.output(event)
    else {
      notifications.receive(event)
      if (event.event !== 'shell.state') publish('terminal:changed', event)
    }
  },
)

const screens = new Screens(client, id => publish('terminal:dirty', id))

function handle<Args extends unknown[]>(channel: string, action: (...args: Args) => unknown) {
  ipcMain.handle(channel, (event, ...args) => {
    const frame = event.senderFrame
    if (event.sender !== window?.webContents || frame?.url !== rendererUrl || frame.parent !== null) {
      throw new Error('Unauthorized Munni IPC sender')
    }
    return action(...args as Args)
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
  publish('settings:open', { ...serverSettings(client.status), notification: notifications.status, codex: codex.status() })
}

function installMenu() {
  const menu = isMac ? Menu.buildFromTemplate([
    { role: 'appMenu' },
    {
      label: 'File',
      submenu: [{
        label: 'Close Terminal',
        accelerator: 'Command+W',
        click: () => publish('terminal:close-shortcut'),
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
  if (!isMac) submenu.insert(position + 1, new MenuItem({ type: 'separator' }))
  Menu.setApplicationMenu(menu)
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
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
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
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  const stopWatchingLayout = () => {
    rendererReady = false
    watchingLayout = false
    screens.clear()
    if (client.status.status === 'connected') void client.request('layout.snapshot', { watch: false }).catch(() => {})
  }
  window.webContents.on('did-start-loading', stopWatchingLayout)
  window.on('closed', () => { window = undefined; stopWatchingLayout() })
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
  app.on('before-quit', () => client.dispose())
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
    handle<[GitTarget, number]>('git:read', (target, limit) => worktrees.read(target, limit))
    handle<[GitTarget, boolean]>('git:connect', (target, reset) => worktrees.connect(target, reset === true ? undefined : async () => {
      if (!window) return
      const selection = await dialog.showOpenDialog(window, {
        title: 'Connect local Git worktree', buttonLabel: 'Connect', properties: ['openDirectory'],
      })
      if (!selection.canceled) return selection.filePaths[0]
    }))
    handle('server:status', () => client.status)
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
    handle('server:reconnect', () => client.connect(true))
    handle('layout:snapshot', async watch => {
      const snapshot = await client.request('layout.snapshot', { watch: watch === true ? true : undefined })
      if (watch === true) {
        watchingLayout = true
        focusNotificationPane()
      }
      return snapshot
    })
    handle<[PaneLink, string]>('layout:pair', (link, code) => client.request('agent.accept', { link, code }))
    handle<[string?]>('layout:create-tab', taskId => client.request('tab.create', { taskId }))
    handle<[string]>('layout:add-page', tabId => client.request('tab.addPage', { tabId }))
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
    handle<[string]>('work:show', taskId => client.request('work.show', { taskId }))
    handle<[string, number]>('work:evidence', (taskId, seq) => client.request('work.evidence', { taskId, seq }))
    const choices = new WorkerChoices(dataDirectory())
    const dev = new DevManager(dataDirectory())
    handle<[DevInput]>('plan:dev', input => runDev(client.request.bind(client), dev, input, confirmDevDeployment))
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
    handle<[PlanTarget]>('plan:implement', request => client.request('plan.implementAssigned', request))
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
    handle<[PaneLink, string, string]>('task:create', async (link, title, projectId) => {
      await createLinkedTask(client.request.bind(client), link, {
        title, projectId,
      })
    })
    handle<[string]>('task:get', async taskId => {
      const { id, title, effectiveWorkingDirectory } = await client.request('task.get', { taskId })
      return { id, title, effectiveWorkingDirectory }
    })
    handle<[string, number]>('terminal:seen', (id, version) => client.request('agent.seen', { sessionId: id, version }))
    handle<[string]>('terminal:attach', id => screens.attach(id))
    handle<[string]>('terminal:detach', id => screens.detach(id))
    handle<[string]>('terminal:frame', id => screens.frame(id))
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
    handle('clipboard:copy', text => {
      if (typeof text !== 'string') throw new Error('Expected clipboard text')
      clipboard.writeText(text)
    })
    try { codex.offerOnStartup() }
    catch (error) {
      dialog.showErrorBox('Codex 연동을 설정하지 못했어요', (error as Error).message + '\n설정에서 다시 시도할 수 있어요.')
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
