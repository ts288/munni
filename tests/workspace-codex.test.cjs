const test = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { duplexPair } = require('node:stream')
const { ConversationStore } = require('../dist/runtime/runtime/conversation-store')
const { saveLayout } = require('../dist/runtime/runtime/layout-store')
const { readMessages, sendMessage } = require('../dist/runtime/runtime/socket')
const { CodexLive } = require('../dist/runtime/runtime/codex-live')
const { AgentLinks } = require('../dist/runtime/server/agent-links')
const { Layout } = require('../dist/runtime/server/layout')
const { QuickChat } = require('../dist/runtime/server/quick-chat')
const { SessionManager } = require('../dist/runtime/server/session-manager')
const { TaskStore } = require('../dist/runtime/server/task-store')
const { Workspaces } = require('../dist/runtime/server/workspaces')
const { createTerminalServer } = require('../dist/runtime/server/service')

const codex = conversationId => ({ provider: 'codex', conversationId })
const json = file => JSON.parse(readFileSync(file, 'utf8'))

// Seed verified members without a provider. A restart below uses fresh stores,
// the actual launch handler and the local App Server stand-in.
function fixture(t) {
  const dir = realpathSync(mkdtempSync('/tmp/mw-'))
  const previous = { ...process.env }
  process.env.MUNNI_RUNTIME_DIR = dir
  process.env.MUNNI_CODEX_MANAGED = '1'
  const shells = new Map()
  t.mock.method(require('node-pty'), 'spawn', (_, args, { env, cwd }) => {
    const shell = {
      args, env, cwd, writes: [], onData(fn) { this.output = fn },
      onExit(fn) { this.exit = () => { this.exit = undefined; fn({ exitCode: 1 }) } },
      write(data) { this.writes.push(data) },
    }
    shells.set(env.MUNNI_SESSION_ID, shell)
    return shell
  })
  const cleanup = []
  t.after(async () => {
    for (const stop of cleanup) await stop()
    for (const shell of shells.values()) shell.exit?.()
    for (const key of ['MUNNI_RUNTIME_DIR', 'MUNNI_CODEX_MANAGED']) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    rmSync(dir, { recursive: true, force: true })
  })

  const taskFile = join(dir, 'tasks.json')
  const file = id => join(dir, 'closed-workspaces', id + '.json')
  const tasks = new TaskStore(taskFile)
  const make = (title, parentTaskId) => tasks.create({ title, parentTaskId, projectId: dir })
  const a = make('A'), b = make('B'), aw = make('Worker A', a.id), bw = make('Worker B', b.id)
  function load() {
    const store = new ConversationStore(dir)
    const sessions = new SessionManager(() => {})
    const layout = new Layout(sessions, tasks, () => {}, dir, store, { show: () => null })
    const members = new Map()
    const agents = new AgentLinks(sessions, layout, tasks, store, () => {}, {
      session: id => members.get(id),
      owner: id => [...members.values()].find(m => m.threadId === id),
    })
    const spaces = new Workspaces(dir, layout, sessions, tasks, agents, store, { hasHistory: () => true })
    function bind(pane, groupId) {
      const { paneId, sessionId } = pane
      const threadId = randomUUID()
      const lease = sessions.reserveCodex({ sessionId, paneId, purpose: 'direct', mode: 'start', cwd: dir,
        capability: shells.get(sessionId).env.MUNNI_CODEX_LAUNCH, executable: process.execPath, path: process.env.PATH })
      const member = { sessionId, groupId, threadId }
      members.set(sessionId, member)
      lease.activate()
      agents.fromRuntime(member, { ...pane, ...codex(threadId), source: 'startup', cwd: dir })
      return { ...pane, threadId, groupId, lease }
    }
    return { store, sessions, layout, agents, spaces, bind }
  }
  const fresh = load()
  function populate() {
    const { layout, bind } = fresh
    const main = bind(layout.createTab({ taskId: a.id }), randomUUID())
    const { tabId } = main
    const worker = bind(layout.split({ target: main, direction: 'left', taskId: aw.id }), main.groupId)
    const other = layout.addPage(tabId, { name: 'Plan B' })
    assert.equal(layout.inheritsTask(other.sessionId), true)
    layout.assignTask(other.sessionId, b.id)
    assert.equal(layout.inheritsTask(other.sessionId), false)
    const second = bind(other, randomUUID())
    const peer = bind(layout.split({ target: second, direction: 'down', taskId: bw.id }), second.groupId)
    const shell = layout.addPage(tabId, { name: 'Logs' })
    layout.assignTask(shell.sessionId, undefined)
    shells.get(shell.sessionId).output('private input and approval')
    return { main, worker, second, peer, shell, tabId }
  }
  return { ...fresh, a, b, aw, bw, dir, shells, file, load, populate, cleanup }
}

test('u-restore: either root reopens one split layout after the primary main exits', t => {
  const { dir, a, b, aw, bw, shells, spaces, layout, populate, file, load } = fixture(t)
  const { main, worker, second, peer, shell, tabId } = populate()
  main.lease.close()
  shells.get(main.sessionId).exit()
  layout.closePane(main.paneId)
  const before = layout.snapshot().tabs[0]
  assert.equal(before.primarySessionId, worker.sessionId)
  spaces.capture(tabId)
  layout.closeTab(tabId)
  const archive = file('workspace-' + tabId)
  assert.equal(json(file(a.id)).workspaceId, tabId)
  assert.equal(json(file(b.id)).workspaceId, tabId)
  const links = json(join(dir, 'conversation-links.json'))
  assert.equal(links.version, 2)
  assert.equal(links.links.find(l => l.taskId === aw.id).mainConversationId, main.threadId)
  assert.equal(links.links.find(l => l.taskId === bw.id).mainConversationId, second.threadId)
  const saved = JSON.stringify([links, json(archive)])
  for (const id of [...shells.keys(), main.groupId, second.groupId]) assert.ok(!saved.includes(id))
  assert.doesNotMatch(saved, /sessionId|private input|approval|pid|socket|MUNNI_|command/)
  assert.deepEqual(spaces.open(b.id), { tabId, restored: true, warnings: [] })
  assert.equal(spaces.open(a.id).restored, false)
  assert.deepEqual(layout.snapshot().tabs, [before])
  assert.equal(shells.size, 5)
  assert.ok(spaces.list().every(t => t.openTabId === tabId))
  layout.closePane(peer.paneId)
  assert.equal(spaces.openSession(peer.sessionId, tabId).tabId, tabId)
  assert.equal(layout.listTabs().length, 1)

  const restarted = load()
  assert.equal(restarted.spaces.open(a.id).tabId, tabId)
  assert.equal(restarted.spaces.open(b.id).restored, false)
  assert.deepEqual(restarted.layout.listPanes().map(p => p.paneId),
    [worker.paneId, second.paneId, peer.paneId, shell.paneId])
  assert.equal(restarted.layout.snapshot().tabs[0].pages[1].direction, 'vertical')
  const group = id => restarted.store.codexGroup(id)
  assert.equal(group(worker.threadId), group(main.threadId))
  assert.equal(group(peer.threadId), group(second.threadId))
  assert.notEqual(group(worker.threadId), group(peer.threadId))
  assert.notEqual(group(worker.threadId), main.groupId)
  assert.deepEqual([...shells.values()].at(-1).args, ['-l'])
  assert.ok([...shells.values()].every(s => !s.writes.length))
})

test('u-restore: old single-root, history-only and open layouts keep their original boundaries', t => {
  const { a, b, dir, file, load, populate, agents, layout, shells } = fixture(t)
  const { worker, main, shell, tabId } = populate()
  const path = join(dir, 'layout.json')
  saveLayout(dir, layout.snapshot(), (id, taskId) => agents.capture(id, taskId))
  const { tabs: [tab], version } = json(path)
  assert.equal(version, 2)
  const linkFile = join(dir, 'conversation-links.json')
  const links = json(linkFile).links.map(({ mainConversationId, ...link }) => link)
  writeFileSync(linkFile, JSON.stringify({ version: 1, links }))
  writeFileSync(path, JSON.stringify({ version: 1, tabs: [tab] }))
  const cold = load()
  assert.equal(cold.layout.listPanes().length, 5)
  assert.equal(cold.spaces.open(b.id).restored, false)
  writeFileSync(path, JSON.stringify({ version: 1, tabs: [] }))
  mkdirSync(join(dir, 'closed-workspaces'))
  writeFileSync(file(a.id), JSON.stringify({ version: 1, root: a.id, tab }))
  const legacy = load()
  assert.equal(legacy.spaces.open(a.id).tabId, tabId)
  assert.deepEqual(legacy.layout.listPanes().map(p => p.paneId), [worker.paneId, main.paneId, shell.paneId])
  assert.equal(legacy.spaces.list().find(item => item.id === b.id).openTabId, undefined)
  const history = 'history-' + tabId
  writeFileSync(file(history), JSON.stringify({ version: 1, root: history, tab: { ...tab, pages: [tab.pages.at(-1)] } }))
  const oldBoard = load()
  assert.equal(oldBoard.spaces.list().find(t => t.historyOnly).id, history)
  assert.equal(oldBoard.spaces.open(history).tabId, tabId)
  assert.deepEqual(oldBoard.layout.listPanes().map(p => p.paneId), [shell.paneId])
  assert.deepEqual([...shells.values()].at(-1).args, ['-l'])
})

test('u-restore: a detached quick pane finds its siblings and a removed root cannot reopen a stale copy', t => {
  const { a, b, layout, spaces, agents, shells, populate, load, dir } = fixture(t)
  const { main, worker, tabId } = populate()
  const quick = layout.addPage(tabId, {}, undefined, { start: 'claude' })
  layout.assignTask(quick.sessionId, undefined)
  shells.get(quick.sessionId).process = 'claude'
  const transcriptPath = join(dir, 'quick.jsonl')
  agents.fromHook({ ...quick, provider: 'claude', conversationId: 'quick-chat', transcriptPath, source: 'startup' })
  spaces.capture(tabId)
  layout.closeTab(tabId)
  assert.equal(spaces.openSession(quick.sessionId).tabId, tabId)
  assert.equal(layout.listPanes(tabId).length, 6)
  assert.equal(spaces.open(b.id).restored, false)
  for (const pane of [main, worker]) {
    const agent = agents.caller(pane.sessionId)
    layout.assignTask(pane.sessionId, undefined)
    agents.remember(agent, pane.sessionId, undefined)
  }
  spaces.capture(tabId)
  layout.closeTab(tabId)
  const restart = load()
  assert.notEqual(restart.spaces.open(a.id).tabId, tabId)
  assert.equal(restart.spaces.open(b.id).tabId, tabId)
  const session = restart.layout.listPanes(tabId).find(p => p.paneId === quick.paneId)
  assert.equal(restart.sessions.quickResume(session.sessionId).transcriptPath, transcriptPath)
  assert.match(shells.get(session.sessionId).args.at(-1), /^claude --resume 'quick-chat'/)
  assert.ok([...shells.values()].every(s => !s.writes.length))
})

test('u-rejoin: reselect live or pending workers, leave a busy PTY alone and require a choice for ambiguous links', t => {
  const { a, aw, bw, spaces, layout, store, shells, populate } = fixture(t)
  const { worker, peer, tabId } = populate()
  layout.closePane(worker.paneId)
  assert.equal(spaces.reconnectTask(aw.id, tabId).sessionId, worker.sessionId)
  assert.equal(shells.size, 5)
  spaces.capture(tabId)
  layout.closeTab(tabId)
  peer.lease.close()
  shells.get(peer.sessionId).process = 'node'
  assert.equal(spaces.open(a.id).tabId, tabId)
  const pending = spaces.reconnectTask(bw.id, tabId)
  assert.notEqual(pending.sessionId, peer.sessionId)
  assert.equal(layout.current(peer.sessionId).tabId, tabId)
  assert.ok(shells.get(pending.sessionId).args.at(-1).includes(peer.threadId))
  layout.closePane(pending.paneId)
  assert.equal(spaces.reconnectTask(bw.id, tabId).sessionId, pending.sessionId)
  assert.equal(shells.size, 6)
  store.set(codex(randomUUID()), bw.id, null)
  assert.equal(spaces.reconnectTask(bw.id, tabId).sessionId, pending.sessionId)
  shells.get(pending.sessionId).exit()
  assert.throws(() => spaces.reconnectTask(bw.id, tabId), /선택/)
  assert.equal(shells.size, 6)
  assert.ok([...shells.values()].every(s => !s.writes.length))
})

test('u-rejoin: a changed owner cannot route a worker into a different plan', t => {
  const { a, b, aw, dir, layout, spaces, shells, populate, load } = fixture(t)
  const { worker, main, tabId } = populate()
  spaces.capture(tabId)
  layout.closeTab(tabId)
  const path = join(dir, 'conversation-links.json')
  const links = json(path)
  links.links.find(link => link.conversationId === main.threadId).taskId = b.id
  writeFileSync(path, JSON.stringify(links))
  const restart = load()
  const result = restart.spaces.open(a.id)
  assert.ok(result.warnings.some(w => w.includes('conversation')))
  assert.throws(() => restart.store.codexGroup(worker.threadId), /original Codex plan/)
  assert.throws(() => restart.spaces.reconnectTask(aw.id, tabId), /확인/)
  assert.ok([...shells.values()].every(s => !s.args.join(' ').includes(worker.threadId)))
})

test('u-rejoin: after restart a worker can resume first and concurrent Tree and saved-list requests share one launch', async t => {
  const { dir, a, b, aw, layout, spaces, shells, populate, cleanup } = fixture(t)
  const { main, worker, second, peer, tabId } = populate()
  spaces.capture(tabId)
  layout.closeTab(tabId)
  const old = new Set(shells.keys())
  const service = createTerminalServer(dir)
  t.mock.method(QuickChat.prototype, 'bind', () => {})
  const requests = t.mock.method(CodexLive.prototype, 'request')
  const clients = []
  // A launcher keeps its socket open for the lifetime of its TUI.
  function call(method, params) {
    const [client, server] = duplexPair()
    clients.push(client)
    service.server.emit('connection', server)
    return new Promise((resolve, reject) => {
      readMessages(client, message => {
        if (message.id === 1) message.ok ? resolve(message.result) : reject(new Error(message.error))
      })
      sendMessage(client, { id: 1, method, params })
    })
  }
  cleanup.push(async () => {
    for (const client of clients) client.destroy()
    await service.codex.stop()
    service.server.close()
  })
  const [opened, selected, again] = await Promise.all([
    call('workspace.open', { taskId: b.id }), call('layout.reconnectTask', { tabId, taskId: aw.id }),
    call('workspace.open', { taskId: a.id }),
  ])
  assert.equal(opened.tabId, tabId)
  assert.equal(again.restored, false)
  assert.equal(selected.paneId, worker.paneId)
  const panes = await call('pane.list', { tabId })
  assert.equal(panes.length, 5)
  assert.equal(shells.size - old.size, 5)
  const launch = async original => {
    const { paneId, sessionId } = panes.find(p => p.paneId === original.paneId)
    const { cwd, env, args } = shells.get(sessionId)
    assert.ok(args.at(-1).includes("resume '" + original.threadId + "'"))
    const result = await call('codex.launch', { sessionId, paneId, purpose: 'restore', mode: 'resume',
      cwd, path: process.env.PATH, roots: [], capability: env.MUNNI_CODEX_LAUNCH,
      executable: join(__dirname, 'helpers/codex-app-server.cjs'), threadId: original.threadId })
    assert.equal(result.threadId, original.threadId)
    return result.remote
  }
  const workerSocket = await launch(worker)
  assert.equal((await call('layout.reconnectTask', { tabId, taskId: aw.id })).sessionId, selected.sessionId)
  const [parentSocket, otherSocket, peerSocket] = await Promise.all([main, second, peer].map(launch))
  assert.equal(workerSocket, parentSocket)
  assert.equal(otherSocket, peerSocket)
  assert.notEqual(parentSocket, otherSocket)
  const calls = requests.mock.calls.map(c => c.arguments)
  assert.deepEqual(calls.filter(([method]) => method === 'thread/resume').map(([, p]) => p.threadId).sort(),
    [main, worker, second, peer].map(p => p.threadId).sort())
  assert.ok(calls.every(([method]) => !method.startsWith('turn/') && method !== 'thread/start'))
  assert.ok([...shells.values()].every(s => !s.writes.length))
})
