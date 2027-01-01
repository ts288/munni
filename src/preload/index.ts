import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { MunniApi } from '../shared/desktop-api'

function subscribe<T>(channel: string, listener: (value: T) => void) {
  const receive = (_event: IpcRendererEvent, value: T) => listener(value)
  ipcRenderer.on(channel, receive)
  return () => ipcRenderer.removeListener(channel, receive)
}

const outputListeners = new Map<string, () => void>()
ipcRenderer.on('terminal:dirty', (_event, id: string) => {
  outputListeners.get(id)?.()
})

const api: MunniApi = {
  quick: {
    isWindow: process.argv.includes('--munni-quick-window'),
    open: () => ipcRenderer.invoke('quick:open'),
    create: tabId => ipcRenderer.invoke('quick:create', tabId),
    view: view => ipcRenderer.invoke('chat:view', view),
    read: (view,recover) => ipcRenderer.invoke('chat:read',view,recover),
    edit: input => ipcRenderer.invoke('chat:edit',input),
    presented: (view,token,version) => ipcRenderer.invoke('chat:presented',view,token,version),
    summary: input => ipcRenderer.invoke('chat:summary',input),
    send: input => ipcRenderer.invoke('chat:send', input),
    stop: (input, version) => ipcRenderer.invoke('chat:stop', input, version),
    respond: input => ipcRenderer.invoke('chat:respond', input),
    requestPane: input => ipcRenderer.invoke('chat:requestPane', input),
    onChanged: listener => subscribe('quick:changed', listener),
    onPredicting: listener => {
      // A newly opened window can join an in-flight prediction.
      let initial = true
      const unsubscribe = subscribe<boolean>('chat:predicting', running => {
        initial = false
        listener(running)
      })
      void ipcRenderer.invoke('chat:predicting').then(running => {
        if (initial) listener(running)
      }).catch(() => {})
      return () => { initial = false; unsubscribe() }
    },
    shortcut: () => ipcRenderer.invoke('quick:shortcut'),
    reveal: (paneId,terminal) => ipcRenderer.invoke('quick:reveal', paneId,terminal),
    onReveal: listener => subscribe('chat:reveal',listener),
    onOpen: listener => subscribe('quick:open', listener),
  },
  settings: {
    onOpen: listener => subscribe('settings:open', listener),
    setQuick: settings => ipcRenderer.invoke('settings:quick', settings),
    setCodexEnabled: enabled => ipcRenderer.invoke('settings:codex', enabled),
    setTheme: theme => ipcRenderer.invoke('settings:theme', theme),
    testNotification: kind => ipcRenderer.invoke('settings:test-notification', kind),
    onNotificationError: listener => subscribe('settings:notification-error', listener),
  },
  git: {
    inclusion: (tabId, repoId, sha) => ipcRenderer.invoke('git:inclusion', tabId, repoId, sha),
    workspace: (tabId, remoteRepoId) => ipcRenderer.invoke('git:workspace', tabId, remoteRepoId),
    read: (target, limit) => ipcRenderer.invoke('git:read', target, limit),
    connect: (target, reset) => ipcRenderer.invoke('git:connect', target, reset),
  },
  ready: () => ipcRenderer.invoke('workbench:ready'),
  requests: {
    show: tabId => ipcRenderer.invoke('requests:show', tabId),
    change: change => ipcRenderer.invoke('requests:change', change),
  },
  work: {
    show: (taskId,before) => ipcRenderer.invoke('work:show', taskId,before),
    evidence: (taskId, seq) => ipcRenderer.invoke('work:evidence', taskId, seq),
  },
  plans: {
    choices: taskId => ipcRenderer.invoke('plan:choices', taskId),
    choose: (taskId, key, value) => ipcRenderer.invoke('plan:choose', taskId, key, value),
    show: taskId => ipcRenderer.invoke('plan:show', taskId),
    review: request => ipcRenderer.invoke('plan:review', request),
    dev: input => ipcRenderer.invoke('plan:dev', input),
    devFix: input => ipcRenderer.invoke('plan:devFix', input),
    revise: requests => ipcRenderer.invoke('plan:revise', requests),
    implement: request => ipcRenderer.invoke('plan:implement', request),
    removeTest: request => ipcRenderer.invoke('plan:removeTest', request),
  },
  tasks: {
    get: id => ipcRenderer.invoke('task:get', id),
    list: () => ipcRenderer.invoke('task:list'),
    openWorkspace: taskId => ipcRenderer.invoke('task:openWorkspace', taskId),
    link: (pane, taskId) => ipcRenderer.invoke('task:link', pane, taskId),
    create: (pane, title, projectId, requestId) => ipcRenderer.invoke('task:create', pane, title, projectId, requestId),
  },
  terminal: {
    onCloseShortcut: listener => subscribe('terminal:close-shortcut', listener),
    seen: (id, version) => ipcRenderer.invoke('terminal:seen', id, version),
    attach: id => ipcRenderer.invoke('terminal:attach', id),
    detach: id => ipcRenderer.invoke('terminal:detach', id),
    frame: id => ipcRenderer.invoke('terminal:frame', id),
    openLink: (id, href) => ipcRenderer.invoke('terminal:open-link', id, href),
    input: (id, input) => ipcRenderer.invoke('terminal:input', id, input),
    resize: (id, cols, rows, width, height) => ipcRenderer.invoke('terminal:resize', id, cols, rows, width, height),
    rename: (id, name) => ipcRenderer.invoke('terminal:rename', id, name),
    kill: id => ipcRenderer.invoke('terminal:kill', id),
    onDirty: (id, listener) => {
      outputListeners.set(id, listener)
      return () => {
        if (outputListeners.get(id) === listener) outputListeners.delete(id)
      }
    },
    onChanged: listener => subscribe('terminal:changed', listener),
  },
  layout: {
    pair: (link, code) => ipcRenderer.invoke('layout:pair', link, code),
    snapshot: watch => ipcRenderer.invoke('layout:snapshot', watch),
    createTab: ({ taskId }) => ipcRenderer.invoke('layout:create-tab', taskId),
    addPage: tabId => ipcRenderer.invoke('layout:add-page', tabId),
    renamePage: (target, name) => ipcRenderer.invoke('layout:rename-page', target, name),
    closePage: (target, sessionIds) => ipcRenderer.invoke('layout:close-page', target, sessionIds),
    splitPane: input => ipcRenderer.invoke('layout:split-pane', input),
    openSession: (sessionId, tabId) => ipcRenderer.invoke('layout:open-session', sessionId, tabId),
    reconnectTask: (taskId, tabId) => ipcRenderer.invoke('layout:reconnect-task', taskId, tabId),
    renameTab: (tabId, name) => ipcRenderer.invoke('layout:rename-tab', tabId, name),
    closeTab: tabId => ipcRenderer.invoke('layout:close-tab', tabId),
  },
  server: {
    status: () => ipcRenderer.invoke('server:status'),
    reconnect: () => ipcRenderer.invoke('server:reconnect'),
    onConnectionChanged: listener => subscribe('server:status', listener),
  },
  clipboard: {
    read: () => ipcRenderer.invoke('clipboard:read'),
    copy: text => ipcRenderer.invoke('clipboard:copy', text),
  },
}

contextBridge.exposeInMainWorld('munni', api)
