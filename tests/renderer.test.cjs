const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
require('./helpers/register-renderer.cjs')
const { createElement } = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

// Render the same TSX as Electron without starting a window or connecting to a user's server.
const { TreeView } = require('../src/renderer/TreeView')
const { DetailSidebar } = require('../src/renderer/Details')
const { WorkspaceViewSwitch } = require('../src/renderer/WorkspaceViews')
const { SessionsSidebar, TerminalTabButton } = require('../src/renderer/Sidebars')
const { TerminalTabStrip, dropIndex, shortcutPage } = require('../src/renderer/TerminalTabStrip')
const { TaskPicker, PairPrompt } = require('../src/renderer/TaskPicker')
const { closePrompt, loadSelection, rememberSelection, rememberPageFocus, pagePane, terminalTabName } = require('../src/renderer/workspace')
const render = (component, props) => renderToStaticMarkup(createElement(component, props))

test('an unlinked terminal offers recovery and hides expired pairing prompts', () => {
  const props = { pane: { sessionId: 's', tabId: 't', paneId: 'p' }, terminal: 'Backend', initialCwd: '/project' }
  const picker = render(TaskPicker, props)
  assert.match(picker, /Saved workspaces/)
  assert.match(picker, /Link existing task/)
  assert.match(picker, /Search tasks or projects/)
  assert.match(picker, /Create new task/)
  const request = { provider: 'codex', code: 'abc123', cwd: '/project', expiresAt: Date.now() + 120000 }
  const prompt = render(PairPrompt, { ...props, request })
  assert.match(prompt, /abc123/)
  assert.match(prompt, /Pair with Backend/)
  request.expiresAt = 0
  assert.equal(render(PairPrompt, { ...props, request }), '')
})

test('new terminals and tasks without a plan show only Context despite saved tab preferences', t => {
  const session = { id: 's', paneId: 'p', name: '1', processStatus: 'running', initialCwd: '/project' }
  const picker = createElement(TaskPicker, { pane: { sessionId: 's', paneId: 'p', tabId: 'w' }, terminal: '1' })
  const props = { connected: true, activeSession: session, sessions: [session], workspaceId: 'w', preference: 'detail' }
  const tabs = html => [...html.matchAll(/<button [^>]*aria-pressed="(true|false)">(Context|Tasks|Plan|Tests|Git)<\/button>/g)]
    .map(([, pressed, label]) => [label, pressed])
  const context = [['Context', 'true']]
  t.after(() => { delete global.localStorage })
  for (const saved of [null, 'Git', 'Tests', 'Plan']) {
    global.localStorage = { getItem: key => key === 'munni.gitOpen.w' && saved === 'Git' ? 'true'
      : key === 'munni.detail' && saved ? JSON.stringify(saved) : null }
    for (const agent of [undefined, 'codex']) {
      session.agent = agent
      const fresh = render(DetailSidebar, { ...props, picker })
      assert.deepEqual(tabs(fresh), context)
      assert.match(fresh, /아직 연결된 작업이 없어요.*<details><summary>저장된 작업/s)
      assert.match(fresh, /Link existing task/)
      assert.match(fresh, /Create new task/)
      assert.doesNotMatch(fresh, /worktree-summary|git-panel|Loading plan/)
    }
    const node = { id: 'goal', title: 'New task', planTaskId: 'goal', waitingFor: [], status: 'pending' }
    const work = { rootId: 'goal', nodes: [node], checks: [], events: [], open: [], cursor: 0 }
    const linked = { ...session, taskId: node.id }
    const task = { ...props, work, node, activeSession: linked, sessions: [linked], centered: true }
    assert.deepEqual(tabs(render(DetailSidebar, task)), context)
    assert.deepEqual(tabs(render(DetailSidebar, { ...task, treePlan: { plan: null } })), context)
    const registered = render(DetailSidebar, { ...task, node: { ...node, planRevision: 1, planStatus: 'draft' } })
    assert.deepEqual(tabs(registered).map(([label]) => label), ['Context', 'Plan', 'Tests', 'Git'])
    assert.deepEqual(tabs(registered).filter(([, pressed]) => pressed === 'true'), [[saved ?? 'Context', 'true']])
  }
})

test('a closed workspace restores the previously selected pane without depending on a running session ID', t => {
  global.localStorage = { getItem: key => key === 'munni.lastPane.w' ? JSON.stringify('worker') : null }
  t.after(() => { delete global.localStorage })
  const leaf = id => ({ kind: 'terminal', id, sessionId: 'replacement-' + id })
  const tab = { id: 'w', pages: [leaf('main'), leaf('worker')] }
  assert.deepEqual(rememberSelection([tab], { tabId: 'w', panes: {} }, []), { tabId: 'w', panes: { w: 'worker' } })
  assert.equal(rememberSelection([{ ...tab, pages: [leaf('main')] }], { tabId: 'w', panes: {} }, []).panes.w, 'main')
  const html = render(TaskPicker, { openWorkspace() {} })
  assert.match(html, /Saved workspaces/)
  assert.doesNotMatch(html, /Link existing task|Create new task|Terminal undefined/)
})

test('app restart selects the last visible workspace and split pane even after shell IDs change', t => {
  const leaf = id => ({ kind: 'terminal', id, sessionId: 'fresh-' + id })
  const tabs = [{ id: 'a', pages: [leaf('1')] }, { id: 'b', pages: [
    leaf('2'), { kind: 'split', id: 'pair', first: leaf('3'), second: leaf('4') },
  ] }]
  const saved = { tabId: 'b', panes: { a: '1', b: '4' } }
  global.localStorage = { getItem: key => key === 'munni.tabSelection' ? JSON.stringify(saved) : null }
  t.after(() => { delete global.localStorage })
  assert.deepEqual(rememberSelection(tabs, loadSelection(), []), saved)
  assert.deepEqual(rememberSelection([tabs[0]], loadSelection(), []), { tabId: 'a', panes: { a: '1' } })
})

function fixture() {
  const nodes = [
    { id: 'goal', title: 'Feature', goal: 'Restore layout', parentTaskId: null, status: 'in_progress' },
    { id: 'api', parentTaskId: 'goal', title: 'Service', worker: { role: 'Save data', dependsOn: [] }, status: 'completed' },
    { id: 'ui', parentTaskId: 'goal', title: 'Client', worker: { role: 'Restore tabs', dependsOn: ['api'] }, status: 'pending' },
  ].map(n => ({ ...n, waitingFor: [], planTaskId: 'goal', effectiveWorkingDirectory: '/project' }))
  const sessions = [{ id: 'agent', paneId: 'p', taskId: 'ui', name: 'UI agent', processStatus: 'running', initialCwd: '/project' }]
  const events = [{ taskId: 'api', kind: 'change', summary: 'Old API change', seq: 1, at: 1 },
    { taskId: 'ui', kind: 'approval', summary: 'Confirm the new field', seq: 2, at: 2 }]
  const work = { rootId: 'goal', cursor: 2, nodes, events, open: [events[1]], checks: [] }
  return { work, sessions, tabId: 'w', selected: 'ui', connected: true }
}

test('tree restores the last visible checkpoint and only displays planned integration checks', t => {
  const props = fixture()
  global.localStorage = { getItem: key => key === 'munni.lastTree.w.goal' ? '1' : null }
  t.after(() => { delete global.localStorage })
  const html = render(TreeView, props)
  assert.match(html, /Since your last visit · 1/)
  assert.match(html, /Open UI agent/)
  assert.match(html, /After · Service ✓/)
  assert.doesNotMatch(html, /Integration tests/)
  props.work.checks.push({ level: 'integration', planTaskId: 'goal', status: 'failed', name: 'Restore' })
  assert.match(render(TreeView, props), /Integration tests/)
})

test('offline Tree keeps details selectable and offers reconnect without opening a stale session ID', () => {
  const props = { ...fixture(), connected: false, resumableTasks: ['ui'] }
  props.sessions[0].agent = 'codex'
  const html = render(TreeView, props)
  assert.doesNotMatch(html, /Open UI agent/)
  assert.match(html, /서버 재연결/)
  assert.match(html, /title="View details" aria-pressed="true"/)
  assert.match(html, /aria-label="Client 터미널 재연결"/)
  const detail = render(DetailSidebar, { ...props, tree: true, node: props.work.nodes[2] })
  assert.match(detail, /Client.*Restore tabs.*마지막으로 확인/s)
  props.connected = true
  assert.doesNotMatch(render(TreeView, props), /터미널 재연결|서버 재연결/)
  props.sessions = []
  assert.match(render(TreeView, props), /세션 종료.*Client 터미널 재연결/s)
  props.resumableTasks = []
  assert.doesNotMatch(render(TreeView, props), /터미널 재연결/)
})

test('Tree keeps parallel execution, selection and review signals independent across task updates', () => {
  const props = fixture()
  const { work } = props
  const [, api, ui] = work.nodes
  work.open = []
  ui.status = 'in_progress'
  work.nodes.push({ ...ui, id: 'sync', title: 'Sync', status: 'blocked' },
    { ...ui, id: 'index', title: 'Index' })
  const html = render(TreeView, props)
  assert.match(html, /완료 1 \/ 4.*진행 중 2.*진행 불가 1/s)
  assert.match(html, /class="tree-node current progress-in_progress"/)
  assert.match(html, /class="tree-node progress-completed"/)
  assert.match(html, /class="tree-node progress-blocked"/)
  assert.match(html, /aria-label="01 · Service · 완료"/)
  assert.match(html, /aria-label="02 · Client · 진행 중"/)
  work.open = [work.events[1]]
  const waiting = render(TreeView, props)
  assert.match(waiting, /진행 중 1.*개입 필요 1.*진행 불가 1/s)
  assert.match(waiting, /class="tree-node current progress-waiting".*승인 대기.*Client/s)
  assert.match(waiting, /aria-label="02 · Client · 승인 대기"/)
  assert.equal(ui.status, 'in_progress')
  ui.status = 'completed'
  api.status = 'pending'
  work.open = []
  const updated = render(TreeView, props)
  assert.match(updated, /class="tree-node current progress-completed"/)
  assert.match(updated, /aria-label="01 · Service · 대기"/)
  assert.match(updated, /진행 중 1/)
})

test('live CLI prompts turn the corresponding Tree card red until input resumes, even without a work note', () => {
  const props = fixture()
  const { work, sessions: [session] } = props
  work.open = []
  work.nodes[2].status = 'in_progress'
  Object.assign(session, { agent: 'codex', agentState: 'waiting' })
  const tree = () => render(TreeView, props)
  assert.match(tree(), /진행 중 0.*개입 필요 1.*aria-label="02 · Client · 입력·승인 대기".*tree-node current progress-waiting/s)
  assert.match(tree(), /Attention · 1.*입력·승인 대기 · Client/s)
  work.open = [work.events[1]]
  assert.match(tree(), /Attention · 1.*Confirm the new field.*aria-label="02 · Client · 승인 대기"/s)
  work.open = []
  assert.match(tree(), /class="tree-node progress-completed"/)
  props.connected = false
  assert.doesNotMatch(tree(), /progress-waiting/)
  props.connected = true
  session.processStatus = 'exited'
  assert.doesNotMatch(tree(), /progress-waiting/)
  session.processStatus = 'running'
  session.agentState = 'running'
  assert.match(tree(), /진행 중 1.*tree-node current progress-in_progress/s)
  work.open = [{ ...work.events[1], kind: 'question' }]
  assert.match(tree(), /tree-node current progress-waiting.*답변 대기/s)
  assert.equal(work.nodes[2].status, 'in_progress')
})

test('Tree follows a confirmed worker before its first Task report without inferring completion from a turn', () => {
  const props = fixture()
  const { work, sessions: [session] } = props
  const worker = work.nodes[2]
  work.open = []
  worker.planStatus = 'confirmed'
  Object.assign(session, { agent: 'codex', agentState: 'idle' })
  const status = () => render(TreeView, props).match(/aria-label="02 · Client · ([^"]+)"/)[1]
  assert.equal(status(), '대기')
  session.agentState = 'running'
  assert.equal(status(), '진행 중')
  assert.equal(worker.status, 'pending')
  props.connected = false
  assert.equal(status(), '대기')
  props.connected = true
  worker.waitingFor = ['api']
  assert.equal(status(), '대기')
  worker.waitingFor = []
  worker.planStatus = 'draft'
  assert.equal(status(), '대기')
  worker.planStatus = 'confirmed'
  worker.status = 'blocked'
  assert.equal(status(), '진행 불가')
  worker.status = 'pending'
  session.agentState = 'done'
  assert.equal(status(), '대기')
  worker.status = 'in_progress'
  assert.equal(status(), '진행 중')
  worker.status = 'completed'
  assert.equal(status(), '완료')
})

test('Tree shows phase progress before and after assignment without treating a phase as a completed Task', () => {
  const { plannedAgents } = require('../src/renderer/plan-tree')
  const props = fixture()
  const { work } = props
  const [root, worker] = work.nodes
  work.nodes = [root]
  work.open = []
  const plan = { id: 'p', taskId: root.id, revision: 1, status: 'confirmed', workers: [], prs: [], tests: [],
    phases: [{ id: 'a', title: 'Save data', status: 'in_progress', dependsOn: [] }] }
  const tree = () => render(TreeView, { ...props, plan, planned: plannedAgents(plan, work) })
  assert.match(tree(), /진행 중 1.*planned-node progress-in_progress/s)
  plan.phases[0].taskId = worker.id
  worker.status = 'pending'
  worker.planStatus = 'confirmed'
  plan.workers = [{ ...worker.worker, taskId: worker.id, commitIds: [], files: [] }]
  work.nodes.push(worker)
  assert.match(tree(), /진행 중 1.*class="tree-node progress-in_progress"/s)
  plan.phases[0].status = 'completed'
  assert.match(tree(), /완료 0 \/ 1.*진행 중 0/s)
  worker.status = 'completed'
  assert.match(tree(), /완료 1 \/ 1.*class="tree-node progress-completed"/s)
})

function revisedDiscussion() {
  const props = fixture()
  const { work, sessions } = props
  const [root, api, ui] = work.nodes
  work.discussion = { taskId: root.id, currentId: 'aim', history: [], nodes: [
    { id: 'aim', parentId: null, title: 'Goal', kind: 'Goal', summary: ['Review'], details: [] },
  ] }
  work.events = []
  work.open = []
  Object.assign(api, { completedAt: 5, lastStatusAt: 5, planStatus: 'confirmed' })
  Object.assign(root, { lastStatusAt: 6, planStatus: 'confirmed' })
  props.plan = { id: 'scope', taskId: root.id, goal: 'Goal', approach: 'New scope',
    status: 'confirmed', confirmedAt: 15, revision: 6, history: [{ revision: 5, at: 10, changes: ['Scope'] }],
    phases: [{ id: 'one', title: 'API phase', taskId: api.id, status: 'pending' }],
    workers: [{ ...api.worker, taskId: api.id, commitIds: [], files: [] }], prs: [], tests: [] }
  sessions.push({ id: 'owner', taskId: root.id, name: 'Main', agent: 'codex', processStatus: 'running' })
  delete ui.worker
  return props
}

test('a revised discussion waits for a fresh implementation request despite retained worker progress', () => {
  const { workStage } = require('../src/shared/context-recovery')
  const props = revisedDiscussion()
  const { plan, work } = props
  const [root, worker] = work.nodes
  const stage = () => workStage(work, plan)
  const tree = () => render(TreeView, props)
  for (const status of ['completed', 'in_progress', 'blocked']) {
    worker.status = status
    assert.equal(stage(), 'confirmed')
    assert.doesNotMatch(tree(), /구현 완료|진행 중 1|진행 불가 1/)
    assert.equal(worker.status, status)
  }
  worker.status = 'completed'
  assert.equal(workStage({ ...work, discussion: undefined }, plan), 'done')
  plan.status = 'draft'
  assert.equal(stage(), 'planning')
  assert.doesNotMatch(tree(), /구현 완료/)
  plan.status = 'confirmed'
  root.implementation = { planId: plan.id, planRevision: plan.revision, at: 16 }
  assert.equal(stage(), 'implementing')
  worker.lastStatusAt = 17
  assert.equal(stage(), 'done')
  assert.match(tree(), /구현 완료/)
})

test('Context shows only the assigned workers and current reports and keeps prior activity in history', () => {
  const { ContextPanel } = require('../src/renderer/Activity')
  const { work, sessions, plan } = revisedDiscussion()
  const [root, worker, retired] = work.nodes
  worker.status = 'in_progress'
  worker.lastStatusAt = 21
  worker.report = { at: 7, text: 'Old report' }
  worker.lastUpdate = { at: 8, seq: 1, taskId: worker.id, kind: 'progress', summary: 'Old progress', next: 'Old next' }
  worker.next = 'Old next'
  worker.nextAt = 8
  retired.lastUpdate = { at: 23, seq: 2, taskId: retired.id, kind: 'change', summary: 'Retired result' }
  work.events.push(worker.lastUpdate, retired.lastUpdate)
  const context = () => render(ContextPanel, { work, node: root, sessions, plan })
  assert.match(context(), /아직 결과 보고가 없어요/)
  assert.doesNotMatch(context(), /Old report|Old progress|Old next|Retired result|Client/)
  worker.report = { at: 24, text: 'Current report' }
  worker.lastUpdate = { ...worker.lastUpdate, seq: 3, at: 25, summary: 'Current progress', next: undefined }
  assert.match(context(), /Current report.*Current progress/s)
  assert.doesNotMatch(context(), /Old next|Retired result/)
  assert.equal(work.events[0].summary, 'Old progress')
})

test('tree scaling keeps manual zoom stable and fits both axes when requested', () => {
  const { treeZoom } = require('../src/renderer/TreeCanvas')
  const size = { width: 1548, height: 680, viewWidth: 1160, viewHeight: 810 }
  assert.equal(treeZoom('auto', size), 74)
  assert.equal(treeZoom('auto', { ...size, viewWidth: 440 }), 65)
  for (const [viewWidth, viewHeight] of [[440, 810], [1160, 280], [2000, 1000]]) {
    const pane = { ...size, viewWidth, viewHeight }
    const fit = treeZoom('fit', pane)
    assert.ok(size.width * fit / 100 <= viewWidth)
    assert.ok(size.height * fit / 100 <= viewHeight)
    assert.equal(treeZoom(125, pane), 125)
  }
  assert.equal(treeZoom(0, size), 10)
  assert.equal(treeZoom(300, size), 200)
})

test('tree can pan one scaled graph in all four directions, even while it fits', () => {
  const { treeFrame, treeZoom } = require('../src/renderer/TreeCanvas')
  for (const size of [
    { width: 508, height: 180, viewWidth: 1400, viewHeight: 850 },
    { width: 1548, height: 980, viewWidth: 440, viewHeight: 375 },
    { width: 1000, height: 600, viewWidth: 1000, viewHeight: 600 },
  ]) {
    for (const zoom of ['auto', 'fit', 10, 100, 200]) {
      const scale = treeZoom(zoom, size) / 100
      const f = treeFrame(size, scale)
      const w = size.width * scale, h = size.height * scale
      const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, a + ' vs ' + b)
      close(f.homeX, w)
      close(f.homeY, h)
      close(f.width - size.viewWidth - f.homeX, w)
      close(f.height - size.viewHeight - f.homeY, h)
      close(f.left - f.homeX + w / 2, size.viewWidth / 2)
      close(f.top - f.homeY, Math.max(0, (size.viewHeight - h) / 2))
    }
  }
})

test('five peers share one parallel group above integration, with zoom controls outside the graph', () => {
  const props = fixture()
  const [root, worker] = props.work.nodes
  props.work.nodes = [root, ...Array.from({ length: 5 }, (_, i) => ({
    ...worker, id: 'peer' + i, title: 'Worker ' + i,
  }))]
  props.work.checks.push({ level: 'integration', planTaskId: 'goal', status: 'not_run' })
  const html = render(TreeView, props)
  assert.match(html, /Zoom out.*Reset zoom to 100%.*Zoom in.*Fit tree to view.*tree-viewport.*tree-graph/s)
  assert.equal(html.match(/class="tree-branches"/g).length, 1)
  assert.equal(html.match(/class="tree-branch"/g).length, 5)
  assert.match(html, /Worker 0.*Worker 1.*Worker 2.*Worker 3.*Worker 4.*Integration tests/s)
})

test('sidebar offers workspace and session actions in menus and keeps the stop button off session rows', () => {
  const { sessions } = fixture()
  sessions[0].agent = 'codex'
  const tabs = [{ id: 'w', name: 'Work', primarySessionId: 'agent', pages: [{ kind: 'terminal', id: 'p', sessionId: 'agent' }] }]
  const props = { sessions, tabs, families: new Map(), connection: 'connected' }
  const html = render(SessionsSidebar, props)
  assert.equal(html.match(/role="menuitem">Rename</g)?.length, 2)
  assert.match(html, /Delete workspace/)
  assert.match(html, /Delete session/)
  assert.match(html, /aria-label="Close Work"/)
  assert.match(html, /aria-label="Saved workspaces"/)
  assert.match(html, /aria-label="Saved workspaces"[^>]*>workspaces<\/button>/)
  assert.match(html, /class="workspace-actions">.*aria-label="Hide left sidebar".*aria-label="New workspace"/)
  assert.doesNotMatch(html, /class="workspace-actions">.*aria-label="Saved workspaces"/)
  assert.doesNotMatch(html, /session-end|Terminate UI agent/)
  assert.doesNotMatch(render(SessionsSidebar, { ...props, connection: 'disconnected' }), /role="menuitem"/)
})

test('close prompts cover active and waiting agents, without warning for idle agents or unrelated split shells', () => {
  const { work, sessions: [session] } = fixture()
  const families = new Map([['ui', work]])
  work.open = []
  Object.assign(session, { name: '2', agent: 'codex', agentState: 'running' })
  const prompt = () => closePrompt([session], families)
  assert.match(prompt(), /Client.*작업 중.*세션을 종료할까요/s)
  session.agentState = 'waiting'
  assert.match(prompt(), /입력 또는 승인 대기 중/)
  session.agentState = 'done'
  assert.equal(prompt(), undefined)
  session.agentState = 'idle'
  assert.equal(prompt(), undefined)
  work.open.push({ ...work.events[1], sessionId: 'other' })
  assert.equal(prompt(), undefined)
  work.open[0].sessionId = session.id
  assert.match(prompt(), /승인 대기 중/)
  const shell = { ...session, agent: undefined }
  assert.equal(closePrompt([shell], families), undefined)
  const worker = { ...session, id: 'second', agent: 'claude', name: 'Backend', agentState: 'running' }
  const group = closePrompt([session, worker, shell], families, 'Logs')
  assert.match(group, /Client.*승인 대기 중.*Backend.*작업 중.*Logs.*세션 3개/s)
  assert.equal(group.match(/종료할까요/g).length, 1)
  session.processStatus = 'exited'
  assert.equal(prompt(), undefined)
  assert.match(closePrompt([session, shell], families, 'Logs'), /Logs.*세션 2개/)
})

test('terminal tabs expose Rename and Close only in their context menu', () => {
  const props = { item: { id: 's2', name: 'Worker' }, connected: true }
  for (const selected of [false, true]) {
    const html = render(TerminalTabButton, { ...props, selected })
    const [tab, menu] = html.split('popover="auto"')
    assert.equal(tab.match(/<button /g)?.length, 1)
    assert.match(tab, /class="terminal-tab-select".*>Worker<\/span>/)
    assert.equal(tab.includes('aria-current="true"'), selected)
    assert.doesNotMatch(tab, /icon-button|Close|End session/)
    assert.match(menu, /role="menu" aria-label="Worker actions"/)
    assert.deepEqual([...menu.matchAll(/role="menuitem"[^>]*>([^<]+)</g)].map(match => match[1]), ['Rename', 'Close'])
  }
  assert.doesNotMatch(render(TerminalTabButton, { ...props, connected: false }), /role="menuitem"/)
})

test('tab dragging uses the centres of variable-width neighbours in both directions', () => {
  const centers = [28, 151, 275, 380]
  assert.equal(dropIndex(centers, 0, 150), 0)
  assert.equal(dropIndex(centers, 0, 151), 1)
  assert.equal(dropIndex(centers, 1, 400), 3)
  assert.equal(dropIndex(centers, 3, 152), 2)
  assert.equal(dropIndex(centers, 3, 151), 1)
  assert.equal(dropIndex(centers, 3, -5), 0)
})

test('saved order is local to one workspace and follows whole tabs through splits, renames and closure', t => {
  global.localStorage = { getItem: key => key === 'munni.pageOrder.w' ? '["c","gone","a","b","a"]' : null }
  t.after(() => { delete global.localStorage })
  const leaf = id => ({ kind: 'terminal', id, sessionId: 's-' + id })
  const page = id => ({ ...leaf(id), page: { id, name: id } })
  const split = { kind: 'split', id: 'split', first: leaf('left'), second: leaf('right'), page: { id: 'c', name: 'Logs' } }
  const tab = { id: 'w', pages: [page('a'), page('b'), split, page('new')] }
  const strip = workspace => render(TerminalTabStrip, { workspace, children: p =>
    createElement(TerminalTabButton, { key: p.page.id, item: p.page, selected: p === split, connected: true }) })
  assert.match(strip(tab), />Logs<.*>a<.*>b<.*>new</)
  assert.match(strip({ ...tab, id: 'other' }), />a<.*>b<.*>Logs<.*>new</)
  assert.deepEqual(tab.pages.map(p => p.page.id), ['a', 'b', 'c', 'new'])
  const saved = { tabId: 'w', panes: { w: 'right' } }
  assert.deepEqual(rememberSelection([tab], saved, [tab]), saved)
  const closed = { ...tab, pages: tab.pages.filter(p => p !== split) }
  assert.equal(rememberSelection([closed], saved, [tab]).panes.w, 'a')
})

test('Command 1–9 follows the current workspace strip, including reordered and split tabs', t => {
  const { orderedPages } = require('../src/renderer/workspace')
  const prefs = new Map([['munni.pageOrder.w', '["c","gone","b","a"]'], ['munni.pagePane.c', '"right"']])
  global.localStorage = { getItem: key => prefs.get(key) ?? null }
  t.after(() => { delete global.localStorage })
  const leaf = id => ({ kind: 'terminal', id, sessionId: 's-' + id })
  const pages = Array.from('abcdefghij', id => ({ ...leaf(id), page: { id, name: id } }))
  pages[2] = { kind: 'split', id: 'split', first: leaf('left'), second: leaf('right'), page: { id: 'c', name: 'Logs' } }
  const workspace = { id: 'w', pages }
  const shortcut = (key, mods = {}, tab = workspace) => shortcutPage(orderedPages(tab), { key, metaKey: true, ...mods })
  assert.equal(pagePane(shortcut('1')), 'right')
  assert.equal(shortcut('2'), pages[1])
  assert.equal(shortcut('3'), pages[0])
  assert.equal(shortcut('9'), pages[8])
  assert.equal(shortcut('9', {}, { ...workspace, pages: pages.slice(0, 8) }), undefined)
  assert.equal(shortcut('1', {}, { id: 'other', pages }), pages[0])
  for (const key of ['0', '10', 'a']) assert.equal(shortcut(key), undefined)
  for (const mods of [{ metaKey: false }, { shiftKey: true }, { ctrlKey: true }, { altKey: true }, { repeat: true },
    { isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }]) assert.equal(shortcut('2', mods), undefined)
  const html = render(TerminalTabStrip, { workspace, children: (page, select, shortcut) =>
    createElement(TerminalTabButton, { key: page.page.id, item: page.page, select, shortcut }) })
  assert.equal(html.match(/aria-keyshortcuts=/g).length, 9)
  assert.match(html, /aria-keyshortcuts="Meta\+1"[^>]*><span[^>]*>Logs</)
  assert.match(html, /aria-keyshortcuts="Meta\+9"[^>]*><span[^>]*>i</)
})

test('switching pages remembers the last focused split even if its tree root changes', t => {
  const storage = new Map()
  global.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }
  t.after(() => { delete global.localStorage })
  const leaf = id => ({ kind: 'terminal', id, sessionId: 's-' + id })
  const page = { kind: 'split', page: { id: 'page-a', name: '1' }, id: 'split', first: leaf('a'), second: leaf('b') }
  const other = { ...leaf('c'), page: { id: 'page-b', name: '2' } }
  const tab = { id: 'workspace', pages: [page, other] }
  rememberPageFocus(tab, 'b')
  rememberPageFocus(tab, 'c')
  assert.equal(pagePane(page, 'c'), 'b')
  assert.equal(pagePane(page, 'a'), 'a')
  const saved = { tabId: tab.id, panes: { workspace: 'c' } }
  assert.equal(rememberSelection([{ ...tab, pages: [page] }], saved, [tab]).panes.workspace, 'b')
  assert.equal(pagePane({ ...leaf('a'), page: page.page }), 'a')
  const html = render(TerminalTabButton, { item: page.page, names: ['Main', 'Logs'], selected: true, connected: true })
  assert.match(html, /aria-label="2 sessions"/)
  assert.equal(html.match(/terminal-tab-select/g).length, 1)
})

test('numbered agent tabs on older servers show the task title without renaming ordinary or custom tabs', t => {
  const { work, sessions: [agent] } = fixture()
  const families = new Map([['ui', work], ['api', work]])
  const sessions = new Map([[agent.id, agent]])
  const page = { kind: 'terminal', id: 'p', sessionId: agent.id, page: { id: 'tab', name: '2' } }
  const name = (tree = page) => terminalTabName(tree, 1, sessions, families)
  agent.name = '1'
  assert.equal(name(), '2')
  agent.agent = 'codex'
  assert.equal(name(), 'Client')
  assert.match(render(TerminalTabButton, { item: { ...page.page, name: name() }, connected: true }), />Client<\/span>/)
  const split = { kind: 'split', id: 'pair', page: page.page, first: page,
    second: { kind: 'terminal', id: 'logs', sessionId: 'logs' } }
  sessions.set('logs', { ...agent, id: 'logs', agent: undefined, name: '3' })
  assert.equal(name(split), 'Client')
  sessions.set('logs', { ...agent, id: 'logs', agent: 'claude', taskId: 'api' })
  assert.equal(name(split), '2')
  page.page.name = 'My tab'
  assert.equal(name(), 'My tab')
  page.page.name = '7'
  global.localStorage = { getItem: key => key === 'munni.manualTabNumber.tab' ? '"7"' : null }
  t.after(() => { delete global.localStorage })
  assert.equal(name(), '7')
})

test('agent tabs use plan order, normalize existing numbers and fit 15 graphemes', () => {
  const { agentTabName, compactTabName } = require('../src/shared/layout')
  const plan = { phases: [{ taskId: 'a' }, { taskId: 'b', tabTitle: '노트 분석 추적' }],
    workers: [{ taskId: 'b' }, { taskId: 'a' }] }
  assert.equal(agentTabName({ id: 'b', title: '마지막 편집을 저장하고 노트 분석 상태를 표시한다' }, plan), '02 · 노트 분석 추적')
  assert.equal(agentTabName({ id: 'a', title: '01 · 벡터 검색' }, plan), '01 · 벡터 검색')
  assert.equal(compactTabName('2.  제목', 2, '02 · 줄바꿈\n 정리'), '02 · 줄바꿈 정리')
  assert.equal(compactTabName('3.14 지원', 1), '01 · 3.14 지원')
  assert.equal(compactTabName('24-hour'), '24-hour')
  assert.equal(compactTabName('제목', 3, '가나다라마바사아자차'), '03 · 가나다라마바사아자차')
  assert.equal(compactTabName('03 · 노트별로 분석 상태와 검색 결과를 표시한다'), '03 · 노트별로 분석…')
  assert.equal(compactTabName('가나다라마바사아👩‍💻차카타', 12), '12 · 가나다라마바사아👩‍💻…')
  assert.equal(compactTabName('가나다라마바사아자차', 100), '100 · 가나다라마바사아…')
})

test('existing auto-named tabs use a compact caption and keep the original title on hover', () => {
  const { work, sessions: [agent] } = fixture()
  const node = work.nodes.find(n => n.id === agent.taskId)
  node.title = '02 · 마지막 편집 내용을 저장하고 분석 상태를 표시한다'
  node.tabName = '02 · 노트 분석 추적'
  agent.name = node.title
  agent.agent = 'codex'
  const page = { kind: 'terminal', id: 'p', sessionId: agent.id, page: { id: 'tab', name: node.title } }
  const label = index => terminalTabName(page, index, new Map([[agent.id, agent]]), new Map([[agent.taskId, work]]))
  assert.equal(label(3), node.tabName)
  page.page.name = '7'
  assert.equal(label(0), node.tabName)
  const html = render(TerminalTabButton, { item: { ...page.page, name: label(2) }, names: [agent.name], connected: true })
  assert.ok(html.includes('title="' + node.title + '"'))
  assert.ok(html.includes('>' + node.tabName + '</span>'))
  page.page.name = '직접 길게 지정한 이름은 그대로 둔다'
  assert.equal(label(0), page.page.name)
})

test('agents use task titles and Tree selects the agent over a helper shell sharing its task', () => {
  const props = fixture()
  const { work, sessions } = props
  const page = { kind: 'terminal', id: 'p', sessionId: 'agent', page: { id: 'page', name: '2' } }
  const workspace = { id: 'w', name: 'Project', primarySessionId: 'agent', pages: [page] }
  const families = new Map([['ui', work]])
  Object.assign(sessions[0], { agent: 'codex', name: '1' })
  const sidebar = () => render(SessionsSidebar, { sessions, tabs: [workspace], families, connection: 'connected' })
  assert.match(sidebar(), /Codex · Client · Project/)
  assert.doesNotMatch(sidebar(), /Project · (2|Client)/)
  sessions[0].name = 'Custom worker'
  assert.match(sidebar(), /Codex · Custom worker · Project · Client/)
  sessions.unshift({ ...sessions[0], id: 'helper', paneId: 'test', agent: undefined, name: 'Shell' },
    { ...sessions[0], id: 'another', paneId: 'remote', name: 'Other workspace' })
  assert.match(render(TreeView, { ...props, workspace }), /title="Open Custom worker"/)
})

test('the workspace toolbar offers Terminal, Tree and Panel with just the current view pressed', () => {
  for (const view of ['terminal', 'tree', 'panel']) {
    const html = render(WorkspaceViewSwitch, { view, select() {} })
    const buttons = [...html.matchAll(/<button [^>]*aria-pressed="(true|false)"[^>]*>.*?<\/svg>(\w+)<\/button>/g)]
    assert.deepEqual(buttons.map(button => button[2]), ['Terminal', 'Tree', 'Panel'])
    assert.deepEqual(buttons.filter(button => button[1] === 'true').map(button => button[2].toLowerCase()), [view])
  }
})

test('the centered panel retains the current detail content without a redundant sidebar toggle', () => {
  const { work, sessions } = fixture()
  work.nodes[0].planRevision = 1
  const props = { work, sessions, connected: true, node: work.nodes[0] }
  for (const mode of [{}, { tree: true }, { tree: true, integration: true }]) {
    const sidebar = render(DetailSidebar, { ...props, ...mode })
    const center = render(DetailSidebar, { ...props, ...mode, centered: true })
    assert.doesNotMatch(center, /Hide right sidebar/)
    assert.match(center, /현재 단계.*다음 행동.*Context.*Plan.*Tests.*Git/s)
    assert.equal(center, sidebar.replace(/<div class="section-bar">.*?<\/div>/, ''))
  }
})

test('the right panel keeps its collapse action in every detail header and in the saved task picker', () => {
  const { work, sessions } = fixture()
  const props = { work, sessions, connected: true, node: work.nodes[0] }
  for (const [heading, mode] of [
    ['task', {}], ['node', { tree: true }], ['integration', { tree: true, integration: true }],
    ['task', { picker: createElement('div', null, 'Select a saved task') }],
  ]) {
    const html = render(DetailSidebar, { ...props, ...mode })
    assert.ok(html.includes('class="section-bar"><h2 class="region-heading">' + heading + '</h2><button'))
    assert.equal(html.match(/aria-label="Hide right sidebar"/g).length, 1)
    if (mode.picker) {
      assert.match(html, /Select a saved task/)
      assert.doesNotMatch(html, /Task detail views/)
    }
  }
})

test('agents appear only for live Codex and Claude sessions, independent of terminal labels', () => {
  const { sessions } = fixture()
  const props = { sessions, tabs: [], families: new Map(), connection: 'connected' }
  sessions[0].name = 'codex'
  assert.doesNotMatch(render(SessionsSidebar, props), /aria-label="Agents"|>codex</)
  sessions.push(
    { ...sessions[0], id: 'a', name: 'Backend', agent: 'codex' },
    { ...sessions[0], id: 'b', name: 'Interface', agent: 'claude' },
    { ...sessions[0], id: 'c', name: 'Finished', agent: 'codex', processStatus: 'exited' },
  )
  const html = render(SessionsSidebar, props)
  assert.match(html, />agents</)
  assert.match(html, /Codex · Backend/)
  assert.match(html, /Claude Code · Interface/)
  assert.doesNotMatch(html, />codex<|Finished|Create session/)
  assert.doesNotMatch(render(SessionsSidebar, { ...props, connection: 'disconnected' }), /aria-label="Agents"/)
})

test('Agents groups follow workspace IDs and share workspace dots, with detached agents still reachable', t => {
  const { sessions: [base], work } = fixture()
  const session = (id, agentState, agent = 'codex') => ({ ...base, id, name: id, paneId: id, agent, agentState })
  const sessions = [session('API', 'running'), session('DetachedWorker', 'done'), session('UI', 'error', 'claude'),
    session('Editor', 'idle'), session('Shell', 'idle', null), { ...session('Old', 'waiting'), processStatus: 'exited' }]
  const leaf = id => ({ kind: 'terminal', id, sessionId: id })
  const tabs = [
    { id: 'w1', name: 'Same', pages: [leaf('Editor'), leaf('Old')] },
    { id: 'w2', name: 'Same', pages: [{ kind: 'split', first: leaf('API'), second: leaf('UI') }, leaf('Shell')] },
    { id: 'empty', name: 'Empty', pages: [] },
  ]
  const families = new Map()
  const sidebar = () => render(SessionsSidebar, { sessions, tabs, active: 'UI', families, connection: 'connected' })
  const agents = () => sidebar().split('aria-label="Agents"')[1]
  assert.match(agents(), /aria-label="Group agents by workspace" aria-pressed="true"/)
  global.localStorage = { getItem: key => key === 'munni.groupAgentsByWorkspace' ? 'false' : null }
  t.after(() => { delete global.localStorage })
  const html = agents()
  assert.match(html, /aria-pressed="true"/)
  assert.equal(html.match(/class="agent-group"/g).length, 3)
  assert.equal(html.match(/agent-group-toggle" aria-expanded="false"/g).length, 3)
  assert.equal(html.match(/<ul aria-label="(?:Same|Detached)" hidden=""/g).length, 3)
  assert.deepEqual([...html.matchAll(/class="session-name"[^>]*>([^<]+)/g)].map(m => m[1]),
    ['Same', 'Editor', 'Same', 'API', 'UI', 'Detached', 'DetachedWorker'])
  assert.match(html, /class="selected"><button[^>]*aria-current="true"[^>]*title="Claude Code · UI/)
  assert.doesNotMatch(html, />Old<|>Shell<|>Empty</)
  const states = () => [...sidebar().matchAll(/status-dot agent-(\w+)/g)].map(m => m[1])
  assert.deepEqual(states(), ['idle', 'running', 'idle', 'idle', 'idle', 'running', 'running', 'error', 'done', 'done'])
  assert.equal(sidebar().match(/aria-label="Failed · Unread"/g)?.length, 1)
  // Even a request on a helper shell must affect both workspace indicators.
  families.set(base.taskId, { ...work, open: [{ taskId: base.taskId, sessionId: 'Shell' }] })
  assert.deepEqual(states(), ['idle', 'waiting', 'idle', 'idle', 'idle', 'waiting', 'running', 'error', 'done', 'done'])
  assert.equal(sidebar().match(/aria-label="Needs attention/g)?.length, 2)
})

test('a workspace shows unread completions after the last running sibling finishes', () => {
  const { sessions: [base] } = fixture()
  const sessions = ['done', 'running', 'done'].map((agentState, i) => ({
    ...base, id: String(i), agent: 'codex', agentState,
  }))
  const pages = sessions.map(({ id }) => ({ kind: 'terminal', id, sessionId: id }))
  const tabs = [{ id: 'w', name: 'Work', pages }]
  const sidebar = () => render(SessionsSidebar, { sessions, tabs, families: new Map(), connection: 'connected' })
  const states = () => [...sidebar().matchAll(/status-dot agent-(\w+)/g)].map(m => m[1])
  assert.deepEqual(states(), ['running', 'running', 'done', 'running', 'done'])
  sessions[1].agentState = 'idle'
  assert.deepEqual(states(), ['done', 'done', 'done', 'idle', 'done'])
  assert.doesNotMatch(sidebar(), /data-running/)
})

test('a pending async question survives turn completion and acknowledgement until it is answered', () => {
  const { workspaceActions } = require('../src/renderer/WorkspaceActions')
  const props = fixture()
  const { work, sessions: [session] } = props
  const families = new Map([[session.taskId, work]])
  work.open = []
  session.agent = 'codex'
  session.agentWait = { kind: 'question', since: 30 }
  const actions = visible => workspaceActions([work], [session], [session], undefined, undefined, visible)
  for (const state of ['running', 'done', 'idle']) {
    session.agentState = state
    assert.match(closePrompt([session], families), /입력 또는 승인 대기 중/)
    assert.match(render(TreeView, props), /tree-node current progress-waiting/)
    assert.deepEqual(actions().map(row => [row.label, row.at]), [['답변 대기', 30]])
    assert.deepEqual(actions(new Set([session.paneId])), [])
  }
  delete session.agentWait
  assert.equal(closePrompt([session], families), undefined)
  assert.deepEqual(actions(), [])
})

test('sidebar dots follow work, a question, completion and acknowledgement', () => {
  const { work, sessions: [session] } = fixture()
  work.open = []
  Object.assign(session, { agent: 'codex', agentState: 'running' })
  const sessions = [session]
  const pages = [{ kind: 'terminal', id: session.paneId, sessionId: session.id }]
  const props = { sessions, tabs: [{ id: 'w', name: 'Work', pages }],
    families: new Map([[session.taskId, work]]), connection: 'connected' }
  const dots = () => [...render(SessionsSidebar, props).matchAll(/status-dot agent-(\w+)/g)].map(m => m[1])
  assert.deepEqual(dots(), ['running', 'running', 'running'])
  session.agentWait = { kind: 'question', since: 30 }
  assert.deepEqual(dots(), ['waiting', 'waiting', 'waiting'])
  session.agentWait.previousTurn = true
  assert.deepEqual(dots(), ['running', 'running', 'running'])
  assert.doesNotMatch(render(SessionsSidebar, props), /개입 필요|답변 대기/)
  assert.match(closePrompt([session], props.families), /입력 또는 승인 대기 중/)
  delete session.agentWait.previousTurn
  session.agentState = 'done'
  assert.deepEqual(dots(), ['done', 'done', 'done'])
  assert.doesNotMatch(render(SessionsSidebar, props), /개입 필요/)
  session.agentState = 'idle'
  assert.deepEqual(dots(), ['idle', 'idle', 'idle'])
  session.agentState = 'done'
  session.agentWait = { kind: 'permission', since: 40 }
  assert.deepEqual(dots(), ['waiting', 'waiting', 'waiting'])
  session.agentWait = { kind: 'question', since: 30 }
  work.open = [{ taskId: session.taskId, sessionId: session.id, kind: 'approval' }]
  assert.deepEqual(dots(), ['waiting', 'waiting', 'waiting'])
  work.open = []
  sessions.push({ ...session, id: 'peer', paneId: 'peer', agentState: 'waiting' })
  pages.push({ kind: 'terminal', id: 'peer', sessionId: 'peer' })
  assert.deepEqual(dots(), ['waiting', 'waiting', 'done', 'waiting'])
})

test('a pending question wins over work until the last request clears in every sidebar view', () => {
  const { work, sessions: [session] } = fixture()
  Object.assign(session, { agent: 'codex', agentState: 'running', conversationRef: 'active' })
  const question = { kind: 'question', taskId: session.taskId, sessionId: session.id, conversationRef: 'active', workspaceId: 'w' }
  const tabs = [{ id: 'w', name: 'Work', pages: [{ kind: 'terminal', id: 'p', sessionId: session.id }] }]
  const families = new Map([[session.taskId, work]])
  const dots = (connection = 'connected') => [...render(SessionsSidebar, { sessions: [session], tabs, families, connection })
    .matchAll(/status-dot agent-(\w+)/g)].map(m => m[1])
  session.agentWait = { kind: 'question', since: 1 }
  work.open = []
  assert.deepEqual(dots(), ['waiting', 'waiting', 'waiting'])
  delete session.agentWait
  assert.deepEqual(dots(), ['running', 'running', 'running'])
  work.open = [question]
  assert.deepEqual(dots(), Array(3).fill('waiting'))
  session.agentState = 'waiting'
  session.agentWait = { kind: 'input', since: 1, running: true }
  assert.deepEqual(dots(), Array(3).fill('waiting'))
  session.agentWait = { kind: 'permission', since: 2 }
  assert.deepEqual(dots(), Array(3).fill('waiting'))
  work.open = []
  assert.deepEqual(dots(), Array(3).fill('waiting'))
  session.agentState = 'running'
  delete session.agentWait
  assert.deepEqual(dots(), Array(3).fill('running'))
  session.agentState = 'done'
  assert.deepEqual(dots(), Array(3).fill('done'))
  session.agentState = 'idle'
  assert.deepEqual(dots(), Array(3).fill('idle'))
  assert.deepEqual(dots('disconnected'), ['idle'])
  session.processStatus = 'exited'
  assert.deepEqual(dots(), ['idle'])
})

test('an approval from another conversation or workspace does not mark the current agent as waiting', () => {
  const { work, sessions: [session] } = fixture()
  Object.assign(session, { agent: 'codex', agentState: 'running', conversationRef: 'current' })
  const tabs = [{ id: 'w', name: 'Work', pages: [{ kind: 'terminal', id: 'p', sessionId: session.id }] }]
  const families = new Map([[session.taskId, work]])
  const sidebar = () => render(SessionsSidebar, { sessions: [session], tabs, families, connection: 'connected' })
  const approval = { ...work.open[0], sessionId: session.id, conversationRef: 'old', workspaceId: 'w' }
  work.open = [approval]
  assert.doesNotMatch(sidebar(), /agent-waiting/)
  assert.match(closePrompt([session], families), /작업 중/)
  approval.conversationRef = 'current'
  approval.workspaceId = 'elsewhere'
  assert.doesNotMatch(sidebar(), /agent-waiting/)
  approval.workspaceId = 'w'
  assert.equal(sidebar().match(/agent-waiting/g)?.length, 3)
})

test('attention dot clears on resolution, task details retain context and fold directory differences', () => {
  const { work, sessions } = fixture()
  const tabs = [{ id: 'w', name: 'Work', primarySessionId: 'agent', pages: [{ kind: 'terminal', id: 'p', sessionId: 'agent' }] }]
  const props = { sessions, tabs, families: new Map([['ui', work]]), connection: 'connected' }
  assert.match(render(SessionsSidebar, props), /Needs attention/)
  work.open = []
  assert.doesNotMatch(render(SessionsSidebar, props), /Needs attention/)
  const detail = render(DetailSidebar, { work, sessions, connected: true, node: work.nodes[0],
    activeSession: { ...sessions[0], taskId: 'goal', initialCwd: '/other' } })
  assert.doesNotMatch(detail, /Verify the working directory/)
  assert.doesNotMatch(detail, /worktree-summary|Started in|\/other/)
  assert.doesNotMatch(detail, /stage-summary|>(Tasks|Plan|Tests|Git)</)
  assert.match(detail, /Restore layout/)
  assert.match(detail, /마지막 진행 기록.*Old API change/s)
  assert.doesNotMatch(detail, /#1|#2/)
  assert.match(detail, /메인 에이전트와 대화/)
})

test('Context shows newest exchanges first and read-only phases below the recap, while the workspace shows current actions', () => {
  const { ContextPanel } = require('../src/renderer/Activity')
  const { work, sessions } = fixture()
  work.open = []
  work.events.push(
    { seq: 7, taskId: 'goal', kind: 'task', summary: 'Added · Example' },
    { seq: 8, taskId: 'goal', kind: 'discussion', summary: 'Old discussion' },
    { seq: 9, taskId: 'goal', kind: 'turn', question: 'How?', summary: 'First answer', action: 'Obsolete' },
    { seq: 10, taskId: 'goal', kind: 'test', summary: 'Passed tests' },
    { seq: 11, taskId: 'goal', kind: 'turn', question: 'Why?', summary: 'Second answer', action: 'Pick a color' },
    { seq: 12, taskId: 'goal', at: 12, kind: 'decision', summary: 'Internal decision', reason: 'Because this is safer' })
  const props = { work, node: work.nodes[0], sessions, plan: { phases: [
    { id: 'p2', title: 'Reproduce', status: 'completed' },
    { id: 'p1', title: 'Fix', status: 'in_progress' },
  ] } }
  const html = render(ContextPanel, props)
  const { workspaceActions } = require('../src/renderer/WorkspaceActions')
  const reminders = () => workspaceActions([work], sessions, sessions).map(r => r.event.action)
  assert.deepEqual(reminders(), ['Pick a color'])
  assert.match(html, /최근 결정.*Internal decision.*Because this is safer.*Why\?.*Second answer.*How\?.*First answer.*Old discussion/s)
  assert.doesNotMatch(html, /#7|Added · Example|Passed tests|Obsolete|Pick a color|메인 에이전트와 대화/)
  assert.match(html, /1\. Reproduce.*2\. Fix/s)
  assert.equal(html.match(/type="checkbox"/g).length, 2)
  assert.equal(html.match(/disabled=""/g).length, 2)
  assert.equal(html.match(/checked=""/g).length, 1)
  assert.doesNotMatch(render(ContextPanel, { ...props, node: work.nodes[1] }), /Second answer|Pick a color|Reproduce/)
  work.events.push({ taskId: 'api', kind: 'turn', seq: 13, question: 'Another task?', summary: 'Worker answer' })
  assert.deepEqual(reminders(), ['Pick a color'])
  assert.doesNotMatch(render(ContextPanel, props), /Worker answer/s)
})

test('sidebar selection is independent from the agent state and workspace priority', () => {
  const { sessions } = fixture()
  sessions[0].agent = 'codex'
  sessions.push({ ...sessions[0], id: 'second', paneId: 'q', agent: 'claude' })
  const tabs = [{ id: 'w', name: 'Work', primarySessionId: 'agent', pages: sessions.map(s =>
    ({ kind: 'terminal', id: s.paneId, sessionId: s.id })) }]
  const states = () => [...render(SessionsSidebar, { sessions, tabs, active: 'agent', activeTab: tabs[0],
    families: new Map(), connection: 'connected' }).matchAll(/status-dot agent-(\w+)/g)].map(m => m[1])
  assert.deepEqual(states(), ['idle', 'idle', 'idle', 'idle'])
  sessions[0].agentState = 'running'
  assert.deepEqual(states(), ['running', 'running', 'running', 'idle'])
  sessions[0].agentState = 'idle'
  assert.deepEqual(states(), ['idle', 'idle', 'idle', 'idle'])
  sessions[0].agentState = 'running'
  sessions[1].agentState = 'done'
  assert.deepEqual(states(), ['running', 'running', 'running', 'done'])
  sessions[0].agentState = 'error'
  assert.deepEqual(states(), ['done', 'done', 'error', 'done'])
  sessions[0].agentState = 'waiting'
  assert.deepEqual(states(), ['waiting', 'waiting', 'waiting', 'done'])
})

test('Git keeps the live graph without a plan and separates main and worker scopes', () => {
  const { GitPanel, WorktreeSummary } = require('../src/renderer/GitPanel')
  const { assignedPlan } = require('../src/shared/work')
  const { work } = fixture()
  const commits = ['Main commit', 'API change', 'Restore UI'].map((message, i) => ({
    id: 'c' + i, order: i + 1, message, purpose: '', status: 'pending', plannedFiles: [],
  }))
  const plan = { taskId: 'goal', tests: [], prs: [{ id: 'pr-internal', repository: 'team/web', title: 'Title', commits }],
    workers: [{ taskId: 'api', commitIds: ['c1'] }, { taskId: 'ui', commitIds: ['c2'] }] }
  const view = { source: 'agent', directory: '/app', status: { root: '/app', head: 'abcd', branch: 'ui', changed: 1 },
    commits: [{ hash: 'abcd', subject: 'Build', parents: ['base', 'other'], time: 123, author: 'Al', branches: ['ui'] }] }
  const git = { view }
  const summary = render(WorktreeSummary, { view, task: '/app', initialCwd: '/initial' })
  assert.match(summary, /ui.*1 file changed/)
  const html = render(GitPanel, { git, work, node: work.nodes[2], plan: assignedPlan(plan, 'ui') })
  assert.match(html, /team\/web.*Title.*Restore UI.*Local commit history.*Build.*HEAD · ui/s)
  assert.doesNotMatch(html, /Main commit|API change|pr-internal/)
  assert.match(html, /class="commit-row".*<path .*<path .*<circle /s)
  const main = render(GitPanel, { git, work, node: work.nodes[0], plan })
  const plannedOnly = render(GitPanel, { git, work, node: work.nodes[0], plan, plannedOnly: true })
  assert.match(plannedOnly, /Main commit/)
  assert.doesNotMatch(plannedOnly, /Local commit history|HEAD · ui|Choose a local worktree/)
  assert.match(main, /Main commit.*Delegated commits · 2.*API change.*Restore UI/)
  assert.match(render(GitPanel, { git, work, node: work.nodes[0] }), /No planned pull requests.*HEAD · ui/)
  assert.match(render(GitPanel, { git, work, node: work.nodes[0], error: 'Plan unavailable' }), /Plan unavailable.*HEAD · ui/)
  assert.match(render(GitPanel, { git }), /No task linked.*HEAD · ui/)
})

test('Tests shows unit scenarios in worker order before integration and prioritizes purpose and pass criteria', () => {
  const { Tests } = require('../src/renderer/Details')
  const { work } = fixture()
  const scenarios = [['flow', 'goal'], ['ui-1', 'ui'], ['api-1', 'api'], ['ui-2', 'ui'], ['root', 'goal']]
  const plan = {
    taskId: 'goal', prs: [], workers: [{ taskId: 'api', commitIds: [] }, { taskId: 'ui', commitIds: [] }],
    tests: scenarios.map(([id]) => ({ id, name: id, taskId: id.startsWith('ui') ? 'ui' : id === 'api-1' ? 'api' : undefined,
      level: id === 'flow' ? 'integration' : 'unit', type: 'UI', purpose: 'Check ' + id,
      given: 'A saved tab', when: 'Reopen', steps: ['Select it', 'Inspect pane'], then: 'The tab is restored' })),
  }
  work.checks = scenarios.map(([id, taskId]) => ({
    id, name: id, taskId, planTaskId: 'goal', level: id === 'flow' ? 'integration' : 'unit',
    status: id === 'ui-1' ? 'stale' : 'passed',
  }))
  work.checks[1].last = { seq: 3, at: 123, run: {
    testId: 'ui-1', planTaskId: 'goal', revision: 1, status: 'passed', source: 'command',
    cwd: '/repo', command: ['npm', 'test'], exitCode: 0,
  } }
  const html = render(Tests, { plan, work, node: work.nodes[0] })
  assert.match(html, /4 \/ 5 passed.*Unit · Service.*Unit · Client.*ui-1.*ui-2.*Unit · Feature.*Integration.*Check flow/s)
  assert.equal(html.match(/Unit · Client/g).length, 1)
  assert.match(html, /Retest.*Check ui-1<\/span><\/summary><dl>.*Preconditions.*A saved tab.*Steps.*Reopen.*Select it.*Inspect pane.*Pass criteria.*The tab is restored.*Previous result.*npm test/s)
  const worker = render(Tests, { plan, work, node: work.nodes[2] })
  assert.match(worker, /1 \/ 2 passed.*Check ui-2/s)
  assert.doesNotMatch(worker, /Integration|Unit · Service/)
  const integration = render(Tests, { plan, work, node: work.nodes[0], integration: true })
  assert.match(integration, /Integration.*Check flow/s)
  assert.doesNotMatch(integration, /Unit ·/)
})

test('Plan repeats prose, tests, PR and commits per subtask including shared PRs and sequential main tasks', () => {
  const { PlanPanel } = require('../src/renderer/PlanPanel')
  const { Tests, StageSummary } = require('../src/renderer/Details')
  const { work, sessions } = fixture()
  const ids = ['fetch', 'persist']
  const plan = {
    id: 'p', revision: 2, status: 'confirmed', taskId: 'goal', goal: 'Save', approach: 'Sync settings',
    workers: [], history: [], updatedAt: 1, confirmedAt: 1,
    phases: ids.map((id, i) => ({ id, title: id, status: i ? 'pending' : 'in_progress',
      implementation: 'Current ' + id + '\n\nChange ' + id, commitIds: ['c-' + id], testIds: ['t-' + id] })),
    prs: [{ id: 'p1', title: 'Settings', purpose: '', scope: 'settings-app · Preferences', commits: ids.map((id, i) => ({
      id: 'c-' + id, message: 'Commit ' + id, order: i + 1, changes: [], plannedFiles: [], testIds: ['t-' + id],
    })) }],
    tests: [...ids].reverse().map(id => ({ id: 't-' + id, name: 'Test ' + id, level: 'unit', type: 'Unit', steps: [],
      purpose: 'Verify ' + id, given: 'Start', when: 'Run', then: 'Done', commitId: 'c-' + id })),
  }
  work.checks = plan.tests.map(t => ({ ...t, status: 'not_run', taskId: 'goal', planTaskId: 'goal' }))
  const html = render(PlanPanel, { work, sessions, plan, taskId: 'goal' })
  assert.match(html, /Save.*Sync settings.*Task order.*fetch.*persist.*Current fetch.*Change fetch.*Test fetch.*settings-app.*Settings.*Commit fetch.*Current persist.*Test persist.*settings-app.*Settings.*Commit persist/s)
  assert.equal(html.match(/aria-label="문단에 의견 추가/g).length, 4)
  assert.doesNotMatch(html, /p1 · Settings/)
  assert.equal(html.match(/1\. Commit fetch/g).length, 1)
  assert.equal(html.match(/class="plan-task-heading"/g).length, 2)
  assert.match(html, /전체 접기.*aria-expanded="true"/s)
  const header = render(StageSummary, { plan, node: work.nodes[0], work })
  assert.match(header, /현재 단계.*fetch.*다음 행동.*persist/)
  assert.doesNotMatch(header, /project|approval|branch|Confirm the new field/)
  const tests = render(Tests, { plan, node: work.nodes[0], work })
  assert.match(tests, /Unit · fetch.*Test fetch.*Unit · persist.*Test persist/s)
})

test('Context folds past exchanges and keeps separate speakers for structured and earlier notes', () => {
  const { ContextPanel, conversationParts } = require('../src/renderer/Activity')
  const { work, sessions } = fixture()
  work.open = []
  const legacy = [
    '사용자는 원인을 함께 살펴보고자 함. 연결 누락을 찾음. 복구 여부는 미확인.',
    '사용자 방향은 검토 우선. 변경 계획 검토·수정 요청. 실제 코드와 대조함.',
    '사용자가 버튼 분리를 요청. 작업을 나눴음.',
    '질문: 요청 내용\n답변: 처리 결과',
  ]
  work.conversations = legacy.map((summary, seq) => ({ kind: 'discussion', taskId: 'goal', summary, seq }))
  work.conversations.push({ kind: 'turn', taskId: 'goal', seq: 5, question: '다음은?', summary: '검토해 주세요.' })
  const html = render(ContextPanel, { work, node: work.nodes[0], sessions })
  assert.equal(html.match(/<b>나<\/b>/g).length, 5)
  assert.equal(html.match(/<b>AI<\/b>/g).length, 5)
  assert.equal(html.match(/aria-expanded="false"/g).length, 4)
  assert.match(html, /aria-expanded="true".*다음은\?.*검토해 주세요/s)
  assert.doesNotMatch(html, /이전 대화 요약/)
  assert.deepEqual(conversationParts(work.conversations[1]), { question: '사용자 방향은 검토 우선. 변경 계획 검토·수정 요청.', answer: '실제 코드와 대조함.' })
  assert.equal(conversationParts({ summary: '한 문장. 다른 문장.' }).question, undefined)
  assert.deepEqual(conversationParts({ question: '원래 질문', summary: '다른 질문? 추가 설명' }),
    { question: '원래 질문', answer: '다른 질문? 추가 설명' })
})

test('Plan + quotes the whole paragraph including hard line breaks and keeps identical paragraphs distinct', () => {
  const { sourceLines, paragraphStarts, PlanProse } = require('../src/renderer/PlanProse')
  const { trimRange } = require('../src/shared/plan-comments')
  const paragraph = '기존 코드의 입력을 확인한다.\r\n다음 단계에서 처리한다.'
  const body = '\n  ' + paragraph + '  \r\n \t\r\n\n' + paragraph + '\n\n마지막 문단\n'
  const lines = sourceLines(body)
  const buttons = paragraphStarts(lines)
  assert.deepEqual([...buttons.keys()], [lines[0].start, lines[2].start, lines[4].start])
  const ranges = [...buttons.values()].map(button => trimRange(body, button.range))
  assert.deepEqual(ranges.map(({ start, end }) => body.slice(start, end)), [paragraph, paragraph, '마지막 문단'])
  assert.equal(ranges[1].start, body.lastIndexOf(paragraph))
  assert.equal(paragraphStarts(sourceLines('\n \n')).size, 0)

  const html = render(PlanProse, { title: '처리', body, notes: [] })
  assert.deepEqual([...html.matchAll(/aria-label="문단에 의견 추가 · 처리 (\d+)"/g)].map(m => m[1]), ['1', '2', '3'])
  assert.doesNotMatch(html, /줄에 의견 추가/)
})

test('review anchors track exact offsets, repeated lines and old notes across reloads', t => {
  const { PlanPanel } = require('../src/renderer/PlanPanel')
  const { commentRange, trimRange } = require('../src/shared/plan-comments')
  const { sourceLines } = require('../src/renderer/PlanProse')
  const { work, sessions } = fixture()
  const implementation = '같은 문장\r\n둘째 줄\r\n\r\n같은 문장\r\n마지막 줄'
  const lines = sourceLines(implementation)
  assert.deepEqual(lines.map(l => l.gap), [false, false, true, false])
  const quote = '같은 문장'
  assert.equal(commentRange(implementation, { quote }), undefined)
  assert.deepEqual(commentRange(implementation, { quote: '둘째 줄' }), { start: 7, end: 11 })
  const range = trimRange(implementation, { start: lines[1].end, end: lines[3].start })
  assert.equal(range.start, implementation.lastIndexOf(quote))
  assert.equal(commentRange(implementation, { quote, range: { start: 1, end: 6 } }), undefined)
  const note = { quote, revision: 2, section: 'phase/x', title: '작업', range, body: '여기만 수정' }
  global.localStorage = { getItem: key => key === 'munni.planReview.plan' ? JSON.stringify({ comments: [note], sent: [] }) : null }
  t.after(() => { delete global.localStorage })
  const plan = { id: 'plan', taskId: 'goal', revision: 2, status: 'draft', updatedAt: 123, goal: 'Goal', approach: 'Steps',
    phases: [{ id: 'x', title: '작업', implementation }], prs: [], tests: [], workers: [], history: [] }
  const html = render(PlanPanel, { work, sessions, taskId: 'goal', plan }).split('class="plan-prose"')[1]
  assert.match(html, /같은 문장.*둘째 줄.*같은 문장.*class="inline-note".*여기만 수정.*마지막 줄/s)
  assert.equal(html.match(/class="inline-note"/g).length, 1)
  assert.equal(html.match(/aria-label="문단에 의견 추가/g).length, 2)
})

test('a drag starting on + covers whole paragraphs in either direction despite wrapped rows', () => {
  const { sourceLines, paragraphStarts, paragraphDragRange } = require('../src/renderer/PlanProse')
  const body = 'first\ncontinued\n\nsecond\n\nthird\ncontinued'
  const paragraphs = paragraphStarts(sourceLines(body))
  const rows = [...paragraphs.keys()].map((start, i) => ({
    dataset: { paragraphStart: String(start) }, getBoundingClientRect: () => ({ top: [10, 200, 260][i] }),
  }))
  const host = { querySelectorAll: () => rows }
  const quote = (index, y) => {
    const anchor = [...paragraphs.values()][index].range
    const { start, end } = paragraphDragRange(host, paragraphs, anchor, y)
    return body.slice(start, end)
  }
  assert.equal(quote(0, 170), 'first\ncontinued')
  assert.equal(quote(0, 211), 'first\ncontinued\n\nsecond')
  assert.equal(quote(2, 211), 'second\n\nthird\ncontinued')
  assert.equal(quote(2, 10), body)
})

test('Test plan separates the purpose and acceptance criteria from Git references and keeps the Tests links', () => {
  const { PlanPanel } = require('../src/renderer/PlanPanel')
  const { Tests } = require('../src/renderer/Details')
  const { work, sessions } = fixture()
  const scenario = { id: 'save', name: '저장 후 재시작', purpose: '상태가 유지되는지 검증한다.',
    level: 'integration', type: '통합', given: '작업이 있다.', when: '다시 시작한다.',
    steps: ['저장한다.', '다시 연다.'], then: '같은 작업이 표시된다.', prId: 'p1', commitId: 'c1' }
  const plan = { id: 'test-plan', taskId: 'goal', revision: 1, goal: 'Restore', status: 'draft', updatedAt: 1,
    phases: [], history: [], workers: [], tests: [scenario, { ...scenario, id: 'check', name: '상태 검사',
      level: 'unit', type: 'UI', steps: [] }],
    prs: [{ id: 'p1', title: 'Restore screens', repository: 'client', scope: 'Workspace',
      commits: [{ id: 'c1', order: 1, message: 'Save state', changes: [], plannedFiles: [], testIds: ['save'] }] }] }
  work.checks = plan.tests.map(t => ({ ...t, taskId: 'goal', planTaskId: 'goal', status: 'not_run' }))
  const props = { plan, work, sessions, node: work.nodes[0], taskId: 'goal' }
  const html = render(PlanPanel, props)
  const section = html.split('<section class="test-plan">')[1].split('</section>')[0]
  assert.match(section, /<summary>.*<strong>저장 후 재시작<\/strong>.*통합 테스트<\/span>.*상태가 유지되는지 검증한다.*<\/summary>.*사전 조건.*작업이 있다.*실행 순서.*다시 시작한다.*<ol><li>저장한다.*<li>다시 연다.*pass-criteria.*통과 기준.*같은 작업이 표시된다/s)
  assert.match(section, /상태 검사.*단위 테스트 · UI/s)
  assert.equal(section.match(/<ol>/g).length, 1)
  assert.doesNotMatch(section, /Restore screens|Save state|client|<dt>PR|<dt>Commit/)
  assert.match(html, /Pull requests &amp; commits.*Restore screens.*Save state/s)
  assert.match(render(Tests, props), /<dt>PR<\/dt>.*Restore screens.*<dt>Commit<\/dt>.*Save state/s)
})

test('Escape cancels plan and test drafts, preserving existing comments and IME composition', () => {
  const { usePlanReview } = require('../src/renderer/PlanReview')
  const { updateReview, useFeedback } = require('../src/renderer/plan-feedback')
  const plan = { id: 'escape-review', taskId: 'goal', revision: 1 }
  const saved = { section: 'phase/x', revision: 1, title: '구현', quote: '저장', body: '기존 의견' }
  let form, state
  function Harness() {
    form = usePlanReview(plan, [], () => {}).unplacedDraft([])
    state = useFeedback(plan.id).review
    return form
  }
  for (const section of ['phase/x', 'test/save']) {
    const draft = { ...saved, section, body: '작성 중' }
    updateReview(plan.id, { comments: [saved], draft, editing: section === saved.section ? 0 : undefined })
    assert.match(render(Harness), /aria-keyshortcuts="Escape"/)
    const escape = { key: 'Escape', nativeEvent: {}, preventDefault() {}, stopPropagation() {} }
    form.props.onKeyDown({ ...escape, nativeEvent: { isComposing: true } })
    form.props.onKeyDown({ ...escape, keyCode: 229 })
    form.props.onKeyDown({ ...escape, key: 'Enter' })
    render(Harness)
    assert.deepEqual(state.draft, draft)
    form.props.onKeyDown(escape)
    render(Harness)
    assert.equal(form, null)
    assert.equal(state.editing, undefined)
    assert.deepEqual(state.comments, [saved])
  }
})

test('Plan and Tests offer feedback and removal per test and share notes by test ID', t => {
  const { PlanPanel } = require('../src/renderer/PlanPanel')
  const { Tests } = require('../src/renderer/Details')
  const { testQuote } = require('../src/shared/plan-comments')
  const { work, sessions } = fixture()
  const tests = ['x', 'y'].map(id => ({ id, name: '저장', level: 'unit', type: 'UI', purpose: '확인', given: '저장 전',
    when: '저장', then: '성공', steps: ['재시작'] }))
  const plan = { id: 'p', taskId: 'goal', revision: 1, goal: 'Save', approach: 'Steps', status: 'draft', updatedAt: 1,
    phases: [], prs: [], workers: [], history: [], tests }
  work.checks = tests.map(test => ({ ...test, taskId: 'goal', planTaskId: 'goal', status: 'not_run' }))
  const comment = { section: 'test/y', title: '저장', revision: 1, quote: testQuote(tests[1]), body: '두 번째만 변경' }
  global.localStorage = { getItem: key => key === 'munni.planReview.p' ? JSON.stringify({ comments: [comment], sent: [] }) : null }
  t.after(() => { delete global.localStorage })
  for (const component of [PlanPanel, Tests]) {
    const html = render(component, { work, plan, sessions, node: work.nodes[0], taskId: 'goal' })
    const rows = html.split('class="review-test"')
    assert.equal(rows.length, 3)
    assert.doesNotMatch(rows[1], /두 번째만 변경/)
    assert.match(rows[2], /class="inline-note".*두 번째만 변경/s)
    for (const row of rows.slice(1)) {
      assert.match(row, /aria-label="테스트에 의견 추가 · 저장".*aria-label="계획에서 테스트 삭제 · 저장"/s)
    }
    assert.match(html, /검토 요청/)
  }
})

test('a selected phase shows only its own summary and aligned, escaped flowcharts before the reviewable prose', () => {
  const { PlanPanel } = require('../src/renderer/PlanPanel')
  const { phasePlan, plannedAgents } = require('../src/renderer/plan-tree')
  const { work, sessions } = fixture()
  const plan = { id: 'plan', taskId: 'goal', status: 'draft', revision: 2, updatedAt: 1, history: [],
    goal: 'Overall goal', approach: 'Parent approach', workers: [], prs: [], tests: [], phases: [
      { id: 'save', title: 'Save phase', summary: 'Save before analysis', status: 'pending',
        implementation: 'Change the call.\n\nKeep the guard.',
        pipeline: { asIs: '  ┌────┐\n  │저장│ [-]\n  └────┘\n<script>', toBe: '[+] Check\n    ↓\n[~] Save' } },
      { id: 'old', title: 'Legacy phase', implementation: 'Existing description.\n\nMore detail.' },
    ] }
  const [phase, legacy] = plannedAgents(plan, work)
  const selected = phasePlan(plan, phase)
  const html = render(DetailSidebar, { tree: true, connected: true, work, node: work.nodes[0], phase,
    workspaceId: 'workspace', sessions, treePlan: { plan }, preference: 'phase', integration: false })
  assert.match(html, /배정 대기.*Save phase.*Save before analysis.*Implementation.*AS-IS.*TO-BE.*Change the call.*Test plan.*Pull requests/s)
  assert.doesNotMatch(html, /Overall goal|Parent approach|Task order|Legacy phase|<script>/)
  assert.equal(html.replace(/<[^>]+>/g, '').match(/Save phase/g).length, 1)
  assert.equal(html.match(/aria-label="문단에 의견 추가/g).length, 2)
  assert.equal(html.match(/<details class="flowchart" open/g).length, 2)
  assert.match(html, /width:4ch">저장/)
  assert.match(html, /class="removed">\[-\]/)
  assert.match(html, /class="added">\[\+\]/)
  assert.match(html, /class="changed">\[~\]/)
  const text = html.match(/<pre [^>]*>(.*?)<\/pre>/s)[1].replace(/<[^>]+>/g, '').replace('&lt;script&gt;', '<script>')
  assert.equal(text, selected.phases[0].pipeline.asIs)
  const old = render(PlanPanel, { work, sessions, plan: phasePlan(plan, legacy), taskId: 'goal', focused: true })
  assert.match(old, /Legacy phase.*Existing description.*Implementation/s)
  assert.doesNotMatch(old, /Parent approach|Task order|AS-IS|TO-BE|Save before analysis/)
  const root = render(PlanPanel, { work, sessions, plan, taskId: 'goal' })
  assert.match(root, /Overall goal.*Parent approach.*Task order.*Save before analysis.*AS-IS.*TO-BE.*Existing description/s)
})

test('Plan places the flowchart once under Implementation and keeps paragraph offsets intact', () => {
  const { PlanPanel } = require('../src/renderer/PlanPanel')
  const { work, sessions } = fixture()
  const pipeline = { asIs: '@flow 저장\n입력 -> 저장', toBe: '@flow 저장\n입력 -> 검사 -> 저장' }
  const show = implementation => {
    const plan = { id: 'flow', taskId: 'goal', status: 'draft', revision: 1, updatedAt: 1, history: [],
      goal: '저장', approach: '', workers: [], prs: [], tests: [],
      phases: [{ id: 'save', title: '저장 변경', summary: '저장 검증', implementation, pipeline }] }
    const html = render(PlanPanel, { work, sessions, plan, taskId: 'goal' })
    assert.equal(html.match(/class="plan-flow"/g).length, 1)
    return html
  }
  for (const title of ['## 구현 계획', '### 4. Implementation — 구현 계획']) {
    const body = ['## 작업 배경', '저장 오류', '## 현재 동작', '즉시 저장', '## 문제점', '검사 누락',
      title, '### 입력 검사', '저장 전에 검사한다.', '## 완료 조건', '오류 입력은 저장하지 않는다.'].join('\n')
    const html = show(body)
    assert.match(html, /저장 검증.*작업 배경.*현재 동작.*검사 누락.*구현 계획<\/h4><section class="plan-flow".*AS-IS.*TO-BE.*입력 검사.*완료 조건.*Test plan/s)
    assert.ok(html.includes('data-paragraph-start="' + body.indexOf('저장 전에 검사한다.') + '"'))
  }
  assert.match(show('## 문제점\n검사 누락\n## 완료 조건\n거부'), /검사 누락.*구현 계획.*plan-flow.*완료 조건/s)
  assert.match(show('## 현재 동작\n바로 저장'), /바로 저장.*구현 계획.*plan-flow.*Test plan/s)
  assert.match(show(''), /Implementation.*plan-flow.*Test plan/s)
})

test('a delegated assignment keeps its own description, prerequisites and dependents when the parent is filtered', () => {
  const { PlanPanel } = require('../src/renderer/PlanPanel')
  const { assignedPlan } = require('../src/shared/work')
  const { work, sessions } = fixture()
  const plan = { id: 'p', taskId: 'goal', status: 'draft', revision: 1, updatedAt: 1, history: [],
    goal: 'Overall goal', approach: 'Parent approach', prs: [], tests: [],
    workers: work.nodes.slice(1).map(n => ({ ...n.worker, taskId: n.id, commitIds: [], files: [] })),
    phases: [{ id: 'ui', title: 'Client settings', taskId: 'ui', summary: 'Restore the selected page.', implementation: 'Use the page ID.' },
      { id: 'api', title: 'Server settings', taskId: 'api', implementation: 'Check the stored data.' }] }
  const child = taskId => render(PlanPanel, { work, sessions, plan: assignedPlan(plan, taskId), taskId })
  assert.match(child('ui'), /Client settings.*Restore the selected page.*선행 작업.*Service.*Use the page ID/s)
  assert.doesNotMatch(child('ui'), /Overall goal|Parent approach|Task order|Server settings|Check the stored data/)
  assert.match(child('api'), /Server settings.*Save data.*후속 작업.*Client/s)
})

test('a draft shows each implementation once and replaces its placeholder when a worker is linked', () => {
  const { plannedAgents, phasePlan } = require('../src/renderer/plan-tree')
  const props = fixture()
  const { work } = props
  const [root, worker] = work.nodes
  work.nodes = [root]
  work.open = work.events = []
  const plan = { taskId: 'goal', workers: [], phases: [
    { id: 'a', title: 'Fetch data', status: 'pending', commitIds: ['ca'] },
    { id: 'b', title: 'Save data', status: 'pending', commitIds: ['cb'], testIds: ['tb'] },
    { id: 'c', title: 'Full flow', status: 'pending', testIds: ['flow'] },
  ], prs: [{ id: 'pr', commits: ['ca', 'cb'].map(id => ({ id, changes: [], plannedFiles: [] })) }],
  tests: [{ id: 'tb', level: 'unit', commitId: 'cb' }, { id: 'flow', level: 'integration' }] }
  work.checks = [{ id: 'flow', planTaskId: 'goal', level: 'integration', status: 'not_run' }]
  const planned = plannedAgents(plan, work)
  assert.deepEqual(planned.map(p => p.id), ['phase/a', 'phase/b'])
  const html = render(TreeView, { ...props, planned, selected: 'phase/b' })
  assert.match(html, /완료 0 \/ 2.*Fetch data.*planned-node current.*Save data.*Integration tests/s)
  assert.equal(html.match(/배정 대기/g).length, 2)
  const selected = phasePlan(plan, planned[1])
  assert.deepEqual(selected.phases.map(p => p.id), ['b'])
  assert.deepEqual(selected.prs[0].commits.map(c => c.id), ['cb'])
  assert.deepEqual(selected.tests.map(t => t.id), ['tb'])
  plan.phases[0].taskId = worker.id
  plan.workers = [{ taskId: worker.id, commitIds: ['ca'] }]
  work.nodes.push(worker)
  const remaining = plannedAgents(plan, work)
  assert.deepEqual(remaining.map(p => p.id), ['phase/b'])
  const assigned = render(TreeView, { ...props, planned: remaining })
  assert.match(assigned, /완료 1 \/ 2/)
  assert.equal(assigned.match(/배정 대기/g).length, 1)
  assert.doesNotMatch(assigned, /Fetch data/)
})

test('PR destinations prefer a declared repository and support older scopes without using internal IDs', () => {
  const { prTarget } = require('../src/renderer/PullRequest')
  const pr = { id: 'pr-vector', scope: 'stellaris-worker-server · Schema' }
  assert.deepEqual(prTarget(pr, '/other'), { name: 'stellaris-worker-server', scope: 'Schema' })
  assert.equal(prTarget({ ...pr, repository: 'team/store' }, '/other').name, 'team/store')
  assert.equal(prTarget({ scope: 'Schema only' }, '/repos/backend/').name, 'backend')
  assert.equal(prTarget({ id: 'pr-vector' }).name, '저장소 미지정')
})

test('approval panels, clipped commands and inline fills share the input background without recoloring the selection', t => {
  const { Screen } = require('../dist/runtime/runtime/screen')
  const { inputSurface, terminalColor } = require('../src/renderer/terminal-colors')
  const screen = new Screen()
  t.after(() => screen.dispose())
  screen.resize(56, 8, 8, 20)
  const gray = '\x1b[48;2;65;69;76m'
  screen.write('\x1b[?25l' + gray + 'Would you like to run the following command?\r\n')
  screen.write('Environment: local\r\nReason: test\r\n$ echo hello\r\n')
  screen.write('\x1b[2m[… 185 lines] ^a view all\x1b[0m\r\n')
  screen.write('\x1b[48;2;99;168;248m1. Yes, proceed (y)\x1b[0m\r\n')
  screen.write(gray + '2. No (esc)\x1b[0m\r\nother ' + gray + 'inline')
  const { lines } = screen.frame()
  const background = run => terminalColor(run.bg, 'background')
  for (const i of [0, 1, 2, 3, 4, 6]) assert.equal(background(lines[i][0]), inputSurface)
  assert.equal(background(lines[5][0]), 'light-dark(rgb(7 76 156), #63a8f8)')
  assert.notEqual(background(lines[7][0]), inputSurface)
  assert.equal(background(lines[7].find(run => run.text.includes('inline'))), inputSurface)
  for (const rgb of [0x41454c, 0x4a4d54]) assert.notEqual(terminalColor(rgb), inputSurface)
})

test('Codex sent messages and the live composer share a surface across wrapped lines, padding and scrollback', t => {
  const { Screen } = require('../dist/runtime/runtime/screen')
  const { isInputBackground, inputSurface, terminalColor } = require('../src/renderer/terminal-colors')
  const screen = new Screen()
  t.after(() => screen.dispose())
  screen.resize(42, 16, 8, 20)
  function draw(row, rgb, text) {
    const start = '\x1b[' + row + ';1H'
    screen.write(start + '\x1b[48;2;' + rgb + 'm' + ' '.repeat(42) + start + text + '\x1b[0m')
  }
  draw(1, '74;77;84', '')
  draw(2, '74;77;84', '› 이전 대화')
  draw(3, '74;77;84', '  두 번째 줄')
  draw(4, '74;77;84', '')
  draw(6, '74;77;84', '› 이미 보낸 메시지')
  draw(8, '74;77;84', 'ordinary output')
  draw(9, '65;69;76', 'ordinary output')
  draw(10, '99;168;248', '› menu option')
  draw(12, '65;69;76', '')
  draw(13, '65;69;76', '› 다음 작업')
  draw(14, '65;69;76', '  확인해줘')
  draw(15, '65;69;76', '')
  screen.write('\x1b[14;11H')
  const frame = screen.frame()
  assert.equal(inputSurface, 'light-dark(#e8e5e4, #30343c)')
  const rows = frame.lines.map(line => isInputBackground(line[0].bg))
  assert.deepEqual(rows, [
    true, true, true, true, false, true, false, true,
    true, false, false, true, true, true, true, false,
  ])
  for (const [i, line] of frame.lines.entries()) {
    for (const run of line) assert.equal(terminalColor(run.bg, 'background') === inputSurface, rows[i])
  }
})

test('Codex quoted answers, padding and other output with the same background use a single surface', t => {
  const { Screen } = require('../dist/runtime/runtime/screen')
  const { inputSurface, terminalColor } = require('../src/renderer/terminal-colors')
  const screen = new Screen()
  t.after(() => screen.dispose())
  screen.resize(40, 10, 8, 20)
  const background = '\x1b[48;2;74;77;84m'
  function line(row, text) {
    const move = '\x1b[' + row + ';1H'
    screen.write(move + background + ' '.repeat(40) + move + text + '\x1b[0m')
  }
  line(2, '')
  line(3, '\x1b[34m↪ \x1b[2mRe: 어느 작업을 유지할까요?')
  line(4, '  \x1b[2m기존 변경도 유지할까요?')
  line(5, '')
  line(6, '  기존 변경은 유지해 줘')
  line(7, '')
  line(9, 'Re: ordinary mail subject')
  const frame = screen.frame()
  const usesInput = line => line.every(run => terminalColor(run.bg, 'background') === inputSurface)
  assert.deepEqual(frame.lines.map(usesInput), [
    false, true, true, true, true, true, true, false, true, false,
  ])
  assert.ok(frame.lines.slice(3, 7).every(usesInput))
})

test('existing terminal lines use Zenbones Light and retain the original dark colors', () => {
  const { terminalColor } = require('../src/renderer/terminal-colors')
  assert.equal(terminalColor(0x282c34), 'light-dark(#f0edec, #282c34)')
  assert.equal(terminalColor(0x1e1e2e), 'light-dark(#e8e4e2, #1e1e2e)')
  assert.equal(terminalColor(0xffffff), 'light-dark(var(--text), #ffffff)')
  assert.equal(terminalColor(0xcdd6f4), 'light-dark(var(--text), #cdd6f4)')
  assert.equal(terminalColor(0x9399b2), 'light-dark(var(--subtle), #9399b2)')
  assert.equal(terminalColor(0xffffff, 'background'), 'light-dark(#2c363c, #ffffff)')
  assert.equal(terminalColor(0xcdd6f4, 'background'), 'light-dark(#2c363c, #cdd6f4)')
  assert.equal(terminalColor(0x9399b2, 'background'), 'light-dark(#4f5e68, #9399b2)')
  assert.equal(terminalColor(0x89b4fa), 'light-dark(#286486, #89b4fa)')
  assert.equal(terminalColor(0xa6e3a1), 'light-dark(#4f6c31, #a6e3a1)')
  assert.equal(terminalColor(0xf9e2af), 'light-dark(#944927, #f9e2af)')
  assert.equal(terminalColor(0xf38ba8), 'light-dark(#a8334c, #f38ba8)')
  assert.equal(terminalColor(0xcba6f7), 'light-dark(#88507d, #cba6f7)')
  assert.equal(terminalColor(0x102030), 'light-dark(rgb(207 223 239), #102030)')
})

test('pair flow sections by title, align shared steps and draw branches with independent arrows', () => {
  const { parseFlows } = require('../src/shared/plan-flow')
  const { layoutFlows } = require('../src/renderer/flow-layout')
  const { PlanFlowchart } = require('../src/renderer/PlanFlowchart')
  const pair = {
    asIs: '@flow 저장\n! 본문 <변경>\n편집기 -> 모의 API -> 완료\n@flow 조회\n조회 -> 표시',
    toBe: '@flow 조회\n조회 -> 표시 | 성공\n조회 -> 조회 | 실패\n@flow 저장\n편집기 -> 저장 큐\n저장 큐 -> POST | 성공\nPOST -> 완료\n저장 큐 -> 중단 | 실패',
  }
  const [save, result] = parseFlows(pair)
  assert.equal(save.title, '저장')
  assert.equal(save.problem, '본문 <변경>')
  assert.equal(save.asIs.get('모의 API').change, 'removed')
  assert.equal(save.toBe.get('편집기').change, 'changed')
  assert.equal(save.toBe.get('POST').change, 'added')
  const [left, right] = layoutFlows(save.asIs, save.toBe)
  const at = (diagram, name) => diagram.steps.find(s => s.node.name === name)
  assert.equal(at(left, '완료').y, at(right, '완료').y)
  assert.equal(at(right, 'POST').y, at(right, '중단').y)
  assert.ok(at(right, 'POST').x < at(right, '중단').x)
  const fork = right.edges.filter(e => e.from.node.name === '저장 큐')
  assert.deepEqual(fork.map(e => [e.label, e.to.node.name]), [['성공', 'POST'], ['실패', '중단']])
  assert.notEqual(fork[0].path, fork[1].path)
  assert.equal(layoutFlows(result.asIs, result.toBe)[1].edges.find(e => e.label === '실패').back, true)
  const html = render(PlanFlowchart, pair)
  assert.equal(html.match(/<details class="flow-comparison" open/g).length, 2)
  assert.match(html, /본문 &lt;변경&gt;.*AS-IS.*TO-BE.*저장 큐.*실패.*중단.*완료/s)
  assert.match(html, /aria-label="되돌아감"/)
  assert.equal(html.match(/<polygon /g).length, 2)
  assert.equal(html.match(/class="flow-link"/g).length, 9)
  assert.equal(new Set([...html.matchAll(/<marker id="([^"]+)/g)].map(m => m[1])).size, 4)
  assert.match(html, /<details class="flow-source">/)
  assert.doesNotMatch(html, /<변경>/)
})

test('rejoins and separate sources have only the links declared by the author', () => {
  const { parseFlows } = require('../src/shared/plan-flow')
  const { layoutFlows } = require('../src/renderer/flow-layout')
  function diagram(toBe) {
    const [pair] = parseFlows({ asIs: '@flow 조회\nEditor', toBe: '@flow 조회\n' + toBe })
    return layoutFlows(pair.asIs, pair.toBe)[1]
  }
  const result = diagram('Editor -> Cache -> DB -> View\nEditor -> DB | skip\nWorker -> DB | write')
  assert.equal(result.steps.length, 5)
  assert.deepEqual(result.edges.map(e => [e.from.node.name, e.to.node.name, e.label]), [
    ['Editor','Cache',''], ['Editor','DB','skip'], ['Worker','DB','write'], ['Cache','DB',''], ['DB','View',''],
  ])
  assert.ok(result.edges.every(e => !e.back && e.to.y > e.from.y && e.path.startsWith('M')))
  const shared = diagram('Read -> Store -> Done\nRead -> Done | cache hit')
  assert.equal(shared.steps.filter(s => s.node.name === 'Done').length, 1)
  const [a,b] = shared.edges.filter(e => e.to.node.name === 'Done')
  assert.equal(a.to, b.to)
  assert.notEqual(a.path, b.path)
  assert.equal(a.label, 'cache hit')
  const retry = diagram('A -> B -> C\nC -> B | 다시 시도\nC -> D | 완료')
  assert.equal(retry.edges.find(e => e.to.node.name === 'B' && e.from.node.name === 'C').back, true)
})

test('unsupported or malformed input stays readable and never mispairs sections', () => {
  const { parseFlows } = require('../src/shared/plan-flow')
  const { PlanFlowchart } = require('../src/renderer/PlanFlowchart')
  for (const toBe of ['something else', '@flow 다른 제목\nA', '@flow X\n', '@flow X\nA ->',
    '@flow X\nA -> B -> C | ambiguous', '@flow X\nA\n@flow X\nB',
    '@flow X\n' + Array.from({length: 25}, (_, i) => String(i)).join(' -> ')]) {
    const pair = { asIs: '@flow X\n<script>', toBe }
    assert.throws(() => parseFlows(pair))
    const html = render(PlanFlowchart, pair)
    assert.doesNotMatch(html, /class="flow-comparison"|<script>/)
    assert.match(html, /&lt;script&gt;/)
  }
})

test('old vertical drawings retain branches, retries, original text and an escape hatch', () => {
  const { legacyFlows } = require('../src/renderer/legacy-flow')
  const { PlanFlowchart } = require('../src/renderer/PlanFlowchart')
  const old = [
    ' ┌───────┐', ' │ 조회  │', ' └───┬───┘', '     ▼', '    (완료)',
  ].join('\n')
  const retry = [
    ' ┌───────┐ [~]', ' │ 조회  │◀──────────┐', ' └───┬───┘           │', '     ▼               │',
    '  ╱─────╲ [+]        │', ' ╱  결과 ╲─재시도────┘', ' ╲       ╱', '  ╲──┬──╱', '     │ 성공', '     ▼', '    (완료)',
  ].join('\n')
  const exit = [
    ' ┌───────┐', ' │ 조회  │', ' └───┬───┘', '     ▼',
    '  ╱─────╲ [+]', ' ╱  결과 ╲─실패─▶ (중단)', ' ╲       ╱', '  ╲──┬──╱', '     │ 성공', '     ▼', '    (완료)',
  ].join('\n')
  const pair = { asIs: old + '\n\n' + old, toBe: retry + '\n\n' + exit }
  const original = structuredClone(pair)
  const sections = legacyFlows(pair)
  assert.equal(sections.length, 2)
  assert.deepEqual(sections[0].toBe.get('결과').links, [{to:'완료', label:'성공'}, {to:'조회', label:'재시도'}])
  assert.equal(sections[1].toBe.get('결과').links[1].to, '중단')
  const html = render(PlanFlowchart, pair)
  assert.equal(html.match(/<details class="flow-comparison" open/g).length, 2)
  assert.match(html, /흐름도 원문.*┌───────┐/s)
  assert.deepEqual(pair, original)
  assert.equal(legacyFlows({asIs:old, toBe:retry.replace('◀', '???')}), undefined)
  assert.equal(legacyFlows({asIs:old, toBe:pair.toBe}), undefined)
})

test('the skill example renders a skimmable plan with technical details folded and acceptance visible', () => {
  const { PlanProse, sourceLines, paragraphStarts } = require('../src/renderer/PlanProse')
  const { implementationOutline } = require('../src/renderer/implementation-outline')
  const skill = fs.readFileSync(require.resolve('../skills/munni-terminal/SKILL.md'), 'utf8')
  const phase = JSON.parse(skill.split("<<'PLAN'\n")[1].split('\nPLAN\n')[0]).phases[0]
  const body = phase.implementation
  const parts = implementationOutline(body, sourceLines(body))
  const html = render(PlanProse, { title: phase.title, body, notes: [] })
  assert.equal(parts.filter(p => p.detail).length, 1)
  assert.match(html, /<details class="prose-detail"><summary>상세 구현<\/summary>.*<code>src\/tokens.ts<\/code>.*<\/details>/s)
  const visible = html.replace(/<details.*?<\/details>/gs, '')
  assert.match(visible, /작업 배경.*현재 동작.*문제점.*동시 요청.*원인.*영향.*구현 계획.*한 번의 연산.*저장소가.*완료 조건.*한 건만 성공/s)
  assert.doesNotMatch(visible, /src\/tokens.ts|##|상세 모두 펼치기/)
  const anchors = paragraphStarts(parts.flatMap(p => p.reviewable ? p.lines : []))
  const quotes = [...anchors.values()].map(({ range }) => body.slice(range.start,range.end))
  assert.equal(quotes.length, 4)
  assert.equal(quotes.filter(s => s.startsWith('- ')).length, 3)
  assert.equal(quotes.filter(s => s.includes('##')).length, 0)
  assert.doesNotMatch(html.split('<h4>구현 계획')[0], /문단에 의견 추가/)
  assert.doesNotMatch(html.split('<h4>완료 조건')[1], /문단에 의견 추가/)
  assert.equal(html.match(/문단에 의견 추가/g).length, quotes.length)
})

test('only implementation paragraphs allow new comments, retaining notes outside that section', () => {
  const { PlanProse } = require('../src/renderer/PlanProse')
  const body = ['시작', '## 1. Background — 작업 배경', '계기', '## Current Behavior', '현재 처리',
    '## Problems', '### 누락', '원인 · 기존 원인', '### 4. 구현 계획', '저장 정책 변경',
    '### 저장', '저장 시점 수정', '#### 상세 구현', '- 저장 전 확인', '#### 완료 조건', '저장 확인',
    '### 복원', '복원 시점 수정', '## Acceptance Criteria', '복원 확인'].join('\n')
  const notes = [{ end: body.indexOf('기존 원인') + '기존 원인'.length, content: createElement('em', { key: 'old' }, '이전 의견') }]
  const html = render(PlanProse, { title: '작업', body, notes })
  assert.match(html, /기존 원인.*이전 의견.*구현 계획/s)
  const starts = [...html.matchAll(/data-paragraph-start="(\d+)"/g)].map(m => Number(m[1]))
  assert.deepEqual(starts, ['저장 정책 변경', '저장 시점 수정', '- 저장 전 확인', '복원 시점 수정'].map(s => body.indexOf(s)))
  assert.equal(html.match(/문단에 의견 추가/g).length, 4)
  const context = render(PlanProse, { title: '분석', body: '## 문제점\n### 누락\n조사 결과', notes: [] })
  assert.doesNotMatch(context, /문단에 의견 추가|data-paragraph-start/)
})

test('optional implementation headings, technical notes and mixed Korean/English survive exact review offsets', () => {
  const { PlanProse, paragraphStarts, sourceLines } = require('../src/renderer/PlanProse')
  const { implementationOutline } = require('../src/renderer/implementation-outline')
  const detail = '- 같은 `jobId`를 확인한다. <script>'
  const body = ['## Implementation', '### 요청 단위 조회', '이번 요청만 조회한다.', '#### 상세 구현', detail,
    '#### 완료 조건', '- 새 결과가 없으면 빈 목록이다.', '### 기존 호출을 유지', '이력도 조회할 수 있다.',
    '#### Implementation Details', detail, '## Acceptance Criteria', '- 기존 호출도 성공한다.'].join('\r\n')
  const parts = implementationOutline(body, sourceLines(body))
  const anchors = paragraphStarts(parts.flatMap(p => p.lines))
  const range = anchors.get(body.lastIndexOf(detail)).range
  assert.equal(body.slice(range.start, range.end), detail)
  const html = render(PlanProse, { body, title: '추천', highlight: range,
    notes: [{ end: range.end, content: createElement('em', {key:'draft'}, '수정 위치') }] })
  assert.equal(html.match(/class="prose-detail"/g).length, 2)
  assert.equal(html.match(/문단에 의견 추가/g).length, 4)
  assert.equal(html.match(/class="prose-detail" open/g).length, 1)
  assert.match(html, /상세 모두 펼치기.*<summary>상세 구현<\/summary>.*<\/details>.*완료 조건.*새 결과가.*<details class="prose-detail" open.*<mark>.*&lt;script&gt;.*수정 위치.*<\/details>.*Acceptance Criteria/s)
  assert.doesNotMatch(html, /<script>|현재 동작|문제점/)
  const unchanged = '### Old Notes\n\n```md\n## Implementation\n```'
  assert.equal(implementationOutline(unchanged, sourceLines(unchanged)), undefined)
})

test('dragging cannot quote closed details or cross read-only sections in either direction', () => {
  const { paragraphDragRange, paragraphStarts, sourceLines } = require('../src/renderer/PlanProse')
  const body = '앞 문단\n\n감춘 내용\n\n뒤 문단'
  const paragraphs = paragraphStarts(sourceLines(body))
  const rows = [...paragraphs.keys()].map((start, index) => ({
    dataset: { paragraphStart: String(start) }, getBoundingClientRect: () => ({ top: index * 50 }),
    closest: () => index === 1,
  }))
  const host = {querySelectorAll: () => rows}
  const [first,,last] = [...paragraphs.values()]
  assert.deepEqual(paragraphDragRange(host, paragraphs, first.range, 130), first.range)
  assert.deepEqual(paragraphDragRange(host, paragraphs, last.range, 0), last.range)
  rows[1].closest = () => false
  assert.deepEqual(paragraphDragRange(host, paragraphs, last.range, 0), { start: 0, end: body.length })
  rows[1].dataset = { reviewBoundary: 'true' }
  assert.deepEqual(paragraphDragRange(host, paragraphs, first.range, 130), first.range)
  assert.deepEqual(paragraphDragRange(host, paragraphs, last.range, 0), last.range)
})

test('long legacy plans use linked purposes and outcomes without replacing prose or its comments', t => {
  const { PlanPanel } = require('../src/renderer/PlanPanel')
  const { work, sessions } = fixture()
  const implementation = '저장 전 확인한다.\n\n' + '기술 제약을 유지한다. '.repeat(50) + '\n\n읽기 오류를 알린다.'
  const plan = { id:'old', taskId:'goal', revision:3, status:'draft', updatedAt:1, history:[],
    goal:'설정', approach:'저장', workers:[], phases:[{id:'a', title:'저장', summary:'누락을 방지한다.',
      implementation, commitIds:['c'], testIds:['t']}],
    prs:[{id:'p',title:'저장 변경',commits:[{id:'c',message:'[FIX] 저장 시 검증',order:1,
      purpose:'유효한 입력만 반영한다.',changes:[],plannedFiles:[],testIds:['t']}]}],
    tests:[{id:'t',name:'빈 입력',type:'단위',steps:[],then:'거부한다.',commitId:'c'}] }
  const initial = JSON.stringify(plan)
  const props = {plan, work, sessions, taskId:'goal'}
  const html = render(PlanPanel, props)
  assert.match(html, /Implementation.*저장 시 검증.*유효한 입력만 반영한다.*연결된 테스트.*거부한다.*<details class="prose-original">.*상세 구현 원문 · 3문단.*저장 전 확인한다.*읽기 오류를 알린다/s)
  const quote = '저장 전 확인한다.'
  const comment = { revision:3, section:'phase/a', title:'저장', quote, body:'확인 필요', range:{start:0,end:quote.length} }
  global.localStorage = {getItem:key=>key==='munni.planReview.old'?JSON.stringify({comments:[comment],sent:[]}):null}
  t.after(()=>{delete global.localStorage})
  const withReview = render(PlanPanel, props)
  assert.match(withReview, /<details class="prose-original" open.*저장 전 확인한다.*확인 필요.*기술 제약/s)
  assert.equal(JSON.stringify(plan), initial)
})

test('Plan shows previous, position and next for mixed assignments in both tree and panel views', t => {
  const { agentOrder, plannedAgents } = require('../src/renderer/plan-tree')
  const props = fixture()
  const { work, sessions } = props
  const plan = { id: 'ordered', taskId: 'goal', goal: 'Overall', approach: 'Shared', revision: 1, status: 'confirmed',
    updatedAt: 1, history: [], prs: [], tests: [], workers: ['api', 'ui'].map(taskId => ({ taskId, role: taskId, commitIds: [], dependsOn: [], files: [] })),
    phases: [
      { id: 'one', title: 'First', implementation: 'First change', taskId: 'ui', status: 'pending' },
      { id: 'two', title: 'Second', implementation: 'Middle change', status: 'pending',
        execution: { model: 'gpt-6.2-sol', effort: 'medium', reason: 'Copy only' } },
      { id: 'three', title: 'Third', implementation: 'Final change', taskId: 'api', status: 'pending' },
      { id: 'four', title: 'Also third', implementation: 'Same worker', taskId: 'api', status: 'pending' },
    ] }
  const planned = plannedAgents(plan, work)
  const order = agentOrder(plan, work, planned)
  assert.deepEqual(order, ['ui', 'phase/two', 'api'])
  const tree = render(TreeView, { ...props, plan, planned })
  assert.equal(tree.match(/role="menuitem">계획 보기/g).length, 3)
  assert.equal(tree.match(/aria-label="다음 실행 설정"/g).length, 3)
  assert.match(tree, /Codex 모델 · 6.2 Sol/)
  assert.match(tree, /추론 수준 · Medium/)
  for (const name of ['6.3 Astra', '6.2 Astra', '6.2 Sol', 'Medium', 'High', 'Extra high']) assert.ok(tree.includes(name))
  global.localStorage = { getItem: key => key === 'munni.child' ? '"Context"' : key === 'munni.gitOpen.w' ? 'true' : null }
  t.after(() => { delete global.localStorage })
  const details = { work, sessions, connected: true, tree: true, treePlan: { plan }, preference: 'child', workspaceId: 'w' }
  for (const centered of [false, true]) {
    const page = (index, node, phase, ids = order) => render(DetailSidebar, {
      ...details, node, phase, centered, planNavigation: { order: ids, index, inspect() {} },
    })
    const first = page(0, work.nodes[2])
    assert.match(first, /First change.*aria-label="이전 작업 계획 보기" disabled="">이전<\/button><span>1\/3<\/span><button [^>]*보기">다음/s)
    const middle = page(1, work.nodes[0], planned[0])
    assert.match(middle, /aria-pressed="true">Plan.*Middle change.*aria-label="이전 작업 계획 보기">이전<\/button><span>2\/3<\/span><button [^>]*보기">다음/s)
    assert.doesNotMatch(middle, /Final change|First change/)
    const last = page(2, work.nodes[1])
    assert.match(last, /Final change.*보기">이전<\/button><span>3\/3<\/span><button [^>]*disabled="">다음/s)
    const single = page(0, work.nodes[0], planned[0], ['phase/two'])
    assert.match(single, /disabled="">이전<\/button><span>1\/1<\/span><button [^>]*disabled="">다음/)
    assert.doesNotMatch(page(0, work.nodes[0]), /class="plan-navigation"/)
  }
})

test('legacy phases get recommendations for their scope and maintain a stable override key after assignment', () => {
  const { workerProfile } = require('../src/shared/worker-execution')
  const plan = { phases: [
    { id: 'copy', title: '오타 수정' },
    { id: 'api', title: '조회 필터' },
    { id: 'move', title: '동시성 제어', commitIds: ['a','b','c'] },
  ], workers: [] }
  const profiles = plan.phases.map(p => workerProfile(plan, 'phase/' + p.id))
  assert.deepEqual(profiles.map(p => [p.recommendation.model, p.recommendation.effort]), [
    ['gpt-6.2-sol', 'medium'], ['gpt-6.2-astra', 'high'], ['gpt-6.3-astra', 'xhigh'],
  ])
  plan.phases[1].taskId = 'child'
  assert.equal(workerProfile(plan, 'child').key, profiles[1].key)
})

test('Tree counts pending plan and test comments once per phase and follows a new assignment', async t => {
  const { treeFeedback, deliverFeedback, updateReview } = require('../src/renderer/plan-feedback')
  const { plannedAgents } = require('../src/renderer/plan-tree')
  const props = fixture()
  const { work } = props
  const plan = { id: 'tree-reviews', taskId: 'goal', revision: 2, status: 'draft', goal: 'Feature', approach: 'Update',
    phases: [{ id: 'a', title: 'First', testIds: ['direct', 'unit'], status: 'pending' },
      { id: 'b', title: 'Second', taskId: 'api', status: 'pending' }],
    tests: [{ id: 'direct', level: 'integration' }, { id: 'unit', level: 'unit' }, { id: 'extra', level: 'integration' }],
    prs: [], workers: [{ taskId: 'api', commitIds: [] }] }
  const comment = section => ({ section, body: 'Update', quote: 'Title', revision: 2, title: 'Feedback' })
  const comments = ['phase/a', 'test/direct', 'test/unit', 'phase/b', 'test/extra'].map(comment)
  const root = { id: 's', paneId: 'p', taskId: 'goal', agent: 'codex', processStatus: 'running' }
  work.checks = [{ level: 'integration', planTaskId: 'goal', id: 'extra', status: 'not_run' }]
  work.nodes[1].ownPlan = { id: 'own-api', revision: 1 }
  updateReview(plan.id, { comments, sent: [{ revision: 2, comments }] })
  updateReview('own-api', { comments: [{ ...comment('task/api'), revision: 1 }] })
  const feedback = treeFeedback(work, plan)
  assert.equal(feedback.count, 6)
  assert.deepEqual(Object.fromEntries(feedback.counts), { 'phase/a': 3, api: 2, 'integration:goal': 1 })
  const html = render(TreeView, { ...props, plan, planned: plannedAgents(plan, work), sessions: [...props.sessions, root] })
  assert.match(html, /tree-zoom.*tree-plan-actions.*의견 반영 요청.*계획대로 구현.*tree-viewport/s)
  assert.match(html, /planned-node has-feedback.*의견 3개/s)
  assert.match(html, /의견 2개/)
  assert.equal(html.match(/has-feedback/g).length, 3)
  plan.phases[0].taskId = 'ui'
  plan.workers.push({ taskId: 'ui', commitIds: [] })
  assert.equal(treeFeedback(work, plan).counts.get('ui'), 3)
  const batch = feedback.batch.map(b => ({ ...b, sessionId: root.id }))
  global.window = { munni: { plans: { revise: async () => { throw new Error('busy') } } } }
  t.after(() => { delete global.window })
  await assert.rejects(deliverFeedback(batch, true), /busy/)
  assert.equal(treeFeedback(work, plan).count, 6)
  global.window.munni.plans.revise = async items => assert.deepEqual(items, batch)
  await deliverFeedback(batch, true)
  assert.equal(treeFeedback(work, plan).count, 0)
})

test('Plan lays out a diamond, a long bypass, a join, retry and disconnected steps without overlapping text', () => {
  const { parseFlows } = require('../src/shared/plan-flow')
  const { layoutFlows } = require('../src/renderer/flow-layout')
  const pair = parseFlows({
    asIs: '@flow 처리\n저장 -> 완료',
    toBe: '@flow 처리\n저장 -> 확인\n확인 -> 조회 | 있음\n확인 -> 생성 | 없음\n생성 -> 조회\n조회 -> 저장 | 재시도\n조회 -> 완료 | 정상\n기타',
  })[0]
  const [short, long] = layoutFlows(pair.asIs, pair.toBe)
  assert.equal(long.steps.length, 6)
  assert.equal(long.edges.length, 6)
  assert.equal(long.edges.filter(e => e.back).length, 1)
  assert.ok(long.edges.every(e => !/NaN|undefined/.test(e.path)))
  assert.ok(short.height < long.height / 2)
  const boxes = [...long.steps, ...long.edges.map(e => e.caption).filter(Boolean)]
  boxes.forEach((a, i) => {
    assert.ok(a.x >= a.width / 2 && a.x + a.width / 2 <= long.width)
    assert.ok(a.y >= a.height / 2 && a.y + a.height / 2 <= long.height)
    for (const b of boxes.slice(i + 1)) {
      assert.ok(Math.abs(a.x - b.x) >= (a.width + b.width) / 2 || Math.abs(a.y - b.y) >= (a.height + b.height) / 2)
    }
  })
})

test('a sent request stays red until its passage changes, and viewing a worker only clears its own unread changes', async t => {
  const { treeFeedback, deliverFeedback, updateReview } = require('../src/renderer/plan-feedback')
  const { plannedAgents } = require('../src/renderer/plan-tree')
  const props = fixture()
  const { work } = props
  const plan = { id: 'mark-feedback', taskId: 'goal', goal: 'Update', revision: 1, status: 'draft',
    phases: [{ id: 'a', title: 'First', implementation: '원래 동작\n\n저장한다.' },
      { id: 'b', taskId: 'api', title: 'Second', implementation: '위치 확인\n\n조회한다.' }],
    tests: [], history: [], prs: [], workers: [{ taskId: 'api', commitIds: [] }] }
  const comments = plan.phases.map(p => ({ section: 'phase/' + p.id, body: '예외 처리', quote: p.implementation.split('\n\n')[1],
    range: { start: p.implementation.indexOf('\n\n') + 2, end: p.implementation.length }, revision: 1, title: p.title }))
  const sources = Object.fromEntries(plan.phases.map(p => ['phase/' + p.id, p.implementation]))
  const store = new Map()
  global.localStorage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) }
  global.window = { munni: { plans: { review: async req => assert.deepEqual(Object.keys(req).sort(),
    ['comments', 'planId', 'revision', 'sessionId', 'taskId']) } } }
  t.after(() => { delete global.localStorage; delete global.window })
  const status = () => treeFeedback(work, plan)
  const tree = () => render(TreeView, { ...props, plan, planned: plannedAgents(plan, work) })
  updateReview(plan.id, { comments, sources })
  await deliverFeedback(status().batch.map(b => ({ ...b, sessionId: 'main' })))
  assert.equal(status().count, 0)
  assert.equal(status().batch.length, 0)
  assert.equal(tree().match(/수정 대기 1개/g).length, 2)
  plan.revision++
  plan.phases[0].implementation = '바뀐 배경\n이전과 다른 설명\n\n저장한다.'
  assert.equal(status().waiting.size, 2)
  assert.equal(status().unread.size, 0)
  plan.revision++
  plan.phases[0].implementation += ' 실패 시 재시도한다.'
  plan.phases[1].implementation = '위치 확인\n\n조건에 맞춰 조회한다.'
  assert.equal(tree().match(/has-revision/g)?.length, 2)
  assert.equal(status().waiting.size, 0)
  status().acknowledge('phase/a')
  assert.deepEqual([...status().unread.keys()], ['api'])
  assert.deepEqual(JSON.parse(store.get('munni.planReview.' + plan.id)).sent[0].seen, [0])
  plan.revision++
  plan.phases[0].status = 'completed'
  assert.deepEqual([...status().unread.keys()], ['api'])
  status().acknowledge('api')
  assert.equal(status().unread.size, 0)
  assert.doesNotMatch(tree(), /has-revision|has-feedback/)
})

test('older reviews match the right occurrence across revisions and stay folded inside implementation details', () => {
  const { PlanPanel } = require('../src/renderer/PlanPanel')
  const { updateReview, treeFeedback } = require('../src/renderer/plan-feedback')
  const { work, sessions } = fixture()
  const body = '## 구현 계획\n### 저장\n저장한다.\n#### 상세 구현\n- 입력 → 저장\n- 확인한다.\n- 입력 → 저장\n## 완료 조건\n성공'
  const quote = '- 입력 → 저장'
  const start = body.lastIndexOf(quote)
  const middle = '## 작업 배경\n중복 처리\n' + body
  const current = middle.slice(0, middle.lastIndexOf(quote)) + '- 입력 → 검사 → 저장\n## 완료 조건\n성공'
  const delta = (revision, from, to) => ({ revision, at: revision, changes: ['Phase api · implementation: ' + from + ' → ' + to] })
  const plan = { id: 'legacy-compare', revision: 4, status: 'draft', taskId: 'goal', goal: '작업', approach: '계획', updatedAt: 1,
    history: [delta(2, body, middle), delta(3, middle, current)], workers: [], tests: [], prs: [],
    phases: [{ id: 'api', title: '검사', implementation: current }] }
  const comment = { title: '검사', section: 'phase/api', quote, body: '두 번째 단계에서 검사', revision: 1,
    range: { start, end: start + quote.length } }
  updateReview(plan.id, { sent: [{ revision: 1, comments: [comment] }] })
  const status = treeFeedback(work, plan)
  assert.equal(status.unread.get('phase/api').length, 1)
  status.acknowledge('phase/api')
  const html = render(PlanPanel, { work, sessions, taskId: 'goal', plan })
  assert.equal(html.match(/data-revised="true"/g)?.length, 1)
  assert.match(html, /<summary>상세 구현<span class="revision-label">변경됨<\/span><\/summary>/)
  assert.match(html, /data-revised="true">.*입력 → 검사 → 저장<\/span><details class="review-change"><summary>변경 내역<\/summary>/)
  assert.match(html, /이전 계획 · Rev. 1 · 7행.*<blockquote>- 입력 → 저장<\/blockquote>.*내 의견.*두 번째 단계에서 검사/s)
  assert.doesNotMatch(html, /<details class="review-change" open/)
})

test('review ranges map continuations, deleted paragraphs, moves and independent adjacent edits', () => {
  const { reviewMarks } = require('../src/renderer/plan-changes')
  const before = '처음\n\n하나\n둘\n\n마지막'
  const locate = (quote, text) => {
    const start = before.indexOf(quote)
    const [mark] = reviewMarks({ revision: 2 }, [{ revision: 1, sources: { 'phase/p': before }, comments: [{
      section: 'phase/p', revision: 1, quote, range: { start, end: start + quote.length },
    }] }], 'phase/p', text)
    return mark.changed?.map(r => text.slice(r.start, r.end))
  }
  assert.deepEqual(locate('하나\n둘', '처음\n\n하나\n둘\n추가\n\n마지막'), ['추가'])
  assert.deepEqual(locate('하나\n둘', '처음\n\n마지막'), [])
  assert.equal(locate('하나\n둘', '하나\n둘\n\n처음\n\n마지막'), undefined)
  assert.deepEqual(locate('둘', '처음\n\n수정 1\n수정 2\n\n마지막'), ['수정 2'])
  assert.equal(locate('하나\n둘', '처음\n\n하나\n둘\n\n새 문단\n\n마지막'), undefined)
})

test('test changes ignore reassignment, preserve other pending comments and keep deleted test feedback accessible', () => {
  const { PlanPanel } = require('../src/renderer/PlanPanel')
  const { updateReview, treeFeedback } = require('../src/renderer/plan-feedback')
  const { testQuote } = require('../src/shared/plan-comments')
  const { work, sessions } = fixture()
  const check = { id: 'check', type: 'unit', name: '조회', purpose: '결과 확인', given: '빈 값', when: '조회',
    then: '이전 조건', steps: ['실행'] }
  const plan = { id: 'test-compare', revision: 2, status: 'draft', taskId: 'goal', goal: '작업', approach: '계획', updatedAt: 1,
    history: [], workers: [], tests: [check], prs: [], phases: [{ id: 'api', title: '조회', implementation: '설명', testIds: ['check'] }] }
  const testNote = { title: '조회', section: 'test/check', quote: testQuote(check), body: '수정해 주세요', revision: 1 }
  const proseNote = { title: '조회', section: 'phase/api', quote: '설명', body: '확인해 주세요', revision: 1 }
  updateReview(plan.id, { sent: [{ revision: 1, comments: [testNote, proseNote] }] })
  const status = () => treeFeedback(work, plan)
  const panel = () => render(PlanPanel, { work, sessions, taskId: 'goal', plan })
  check.prId = 'pr-x'
  assert.equal(status().waiting.get('phase/api'), 2)
  check.then = '변경한 조건'
  assert.equal(status().unread.get('phase/api')?.length, 1)
  assert.equal(status().waiting.get('phase/api'), 1)
  assert.match(panel(), /class="review-test" data-revised="true".*<details class="review-change">.*이전 조건.*내 의견.*수정해 주세요.*현재 테스트 계획.*변경한 조건/s)
  status().acknowledge('phase/api')
  assert.equal(status().waiting.get('phase/api'), 1)
  plan.tests = []
  plan.history.push({ revision: 3, at: 3, changes: ['Removed Test check · 조회'] })
  plan.revision++
  assert.match(panel(), /삭제됨 · 조회.*삭제 내역.*이전 조건.*수정해 주세요/s)
})

test('tree displays mixed planned and assigned workers in real dependency waves, without implying missing dependencies', () => {
  const { plannedAgents, executionRows } = require('../src/renderer/plan-tree')
  const { treeWires } = require('../src/renderer/TreeLinks')
  const { previewOrder } = require('../src/shared/plan-order')
  const props = fixture()
  const { work } = props
  work.nodes = work.nodes.slice(0, 2)
  const plan = {
    id: 'schedule',
    taskId: 'goal',
    revision: 1,
    status: 'draft',
    tests: [],
    prs: [],
    history: [],
    workers: [{ taskId: 'api', role: 'Service', dependsOn: [], commitIds: [], files: [] }],
    phases: [
      { id: 'a', taskId: 'api' },
      { id: 'b', dependsOn: [] },
      { id: 'c', dependsOn: ['a', 'b'] },
      { id: 'd', dependsOn: ['c'] },
      { id: 'e', dependsOn: ['c'] },
    ].map((ph) => ({ ...ph, title: ph.id, status: 'pending' })),
  }
  const planned = plannedAgents(plan, work)
  const { rows } = executionRows(work.nodes.slice(1), planned, plan)
  assert.deepEqual(
    rows.map((row) => row.map((n) => n.id)),
    [['api', 'phase/b'], ['phase/c'], ['phase/d', 'phase/e']]
  )
  const html = render(TreeView, { ...props, plan, planned })
  assert.equal(html.match(/class="tree-branches"/g).length, 3)
  assert.match(html, /data-row="3" data-step="dev:goal"/)
  assert.doesNotMatch(html, /level-title|\d+단계/)
  assert.equal(html.match(/병렬 2개/g).length, 2)
  assert.match(html, /01 \+ 02 완료 후 시작/)
  assert.match(html, /data-step="phase\/e" data-row="2"/)
  assert.equal(previewOrder({ ...plan, approach: '작업 순서 · (01)과 (02) 병렬.' }), undefined)
  const unknown = {
    workers: [],
    phases: [
      { title: '01 · A', id: 'a' },
      { title: '02 · B', id: 'b' },
    ],
  }
  for (const approach of [
    '목표 · (01)과 (02)는 병렬',
    '작업 순서 · (01)과 (02) 모두 수정한다.',
    '작업 순서 · (02)와 (01) 병렬.',
    '작업 순서 · (01) 먼저. (01) 이후 (02).',
  ]) {
    assert.equal(previewOrder({ ...unknown, approach }), undefined)
  }
  const points = new Map([
    ['a', { x: 150, halfWidth: 140, row: 0, top: 76, bottom: 290 }],
    ['b', { x: 450, halfWidth: 140, row: 0, top: 76, bottom: 250 }],
    ['c', { x: 300, halfWidth: 180, row: 1, top: 366, bottom: 540 }],
    ['d', { x: 300, halfWidth: 140, row: 2, top: 616, bottom: 800 }],
  ])
  const wires = treeWires(
    points,
    [
      { from: 'a', to: 'c' },
      { from: 'b', to: 'c' },
      { from: 'b', to: 'd' },
    ],
    600
  )
  assert.equal(wires[0].d, 'M150 290 V342 H300 V360')
  assert.equal(wires[1].d, 'M450 250 V342 H300 V360')
  assert.equal(wires[2].d, 'M450 250 V302 H480 V592 H300 V610')
})

test('review storage failures are visible and do not discard the draft in memory', t => {
  const { updateReview, useFeedback } = require('../src/renderer/plan-feedback')
  const { usePlanReview } = require('../src/renderer/PlanReview')
  const previous = Object.getOwnPropertyDescriptor(global, 'localStorage')
  t.after(() => {
    if (previous) Object.defineProperty(global, 'localStorage', previous)
    else delete global.localStorage
  })
  const plan = { id: 'quota-test', revision: 1 }
  const draft = { section: 'phase/a', title: 'Test', revision: 1, quote: 'A', body: 'Unsaved' }
  let available = false
  Object.defineProperty(global, 'localStorage', { configurable: true, value: {
    getItem: () => null, setItem: () => { if (!available) throw Error('quota') },
  } })
  function Harness() {
    assert.deepEqual(useFeedback(plan.id).review.draft, draft)
    return usePlanReview(plan, [], () => {}).toolbar
  }
  updateReview(plan.id, { draft })
  assert.match(render(Harness), /저장하지 못했어요/)
  available = true
  updateReview(plan.id, { draft })
  assert.doesNotMatch(render(Harness), /저장하지 못했어요/)
})

test('request overview keeps completion, Git observations and test failures distinct', () => {
  const { RequestOverview, RequestDetails } = require('../src/renderer/Requests')
  const item = { id: 'r1', title: '한글 입력 수정', turns: [
    { id: 'a', status: 'review', kind: 'investigation', provider: 'codex', at: 1, subject: '자모 분리 원인' },
    { id: 'b', status: 'completed', kind: 'change', provider: 'codex', at: 2, subject: '수정', summary: '패치 적용',
      git: { count: 1, files: ['src/input.ts'] }, test: 'failed' },
  ] }
  const view = { board: { enabled: true }, selected: item, visible: [item], items: [item], filter: 'all' }
  const overview = render(RequestOverview, { view, plans: [], connected: true })
  assert.match(overview, /완료 <b>1/)
  assert.doesNotMatch(overview, /테스트 실패|requests-done/)
  const detail = render(RequestDetails, { view, sessions: [] })
  assert.match(detail, /테스트 실패/)
  assert.match(detail, /자모 분리 원인/)
  assert.match(detail, /src\/input.ts/)
  assert.match(detail, /여기부터 분리/)
  assert.doesNotMatch(detail, /터미널 열기/)
})

test('workspace topics show distinct tasks, preserve empty user groups and respect the active filter', () => {
  const { RequestOverview, RequestDetails } = require('../src/renderer/Requests')
  const board = { enabled: true, groups: [{ id: 'ui', title: '앱 화면 개선' }, { id: 'docs', title: '문서' }] }
  const items = ['아이콘 변경', '화면 배치'].map((title, i) => ({ id: 'item' + i, title, groupId: 'ui', turns: [
    { id: 'a' + i, status: i ? 'in_progress' : 'completed', kind: 'change', provider: 'codex', at: 10 - i, subject: title },
  ] }))
  const view = { board, selected: items[1], visible: items, items, filter: 'all' }
  const overview = render(RequestOverview, { view, plans: [], connected: true })
  assert.match(overview, /앱 화면 개선/)
  assert.match(overview, /화면 배치/)
  assert.match(overview, /아이콘 변경/)
  assert.match(overview, /문서 그룹 편집/)
  const detail = render(RequestDetails, { view, sessions: [] })
  assert.match(detail, /작업 그룹/)
  assert.match(detail, /새 그룹 만들기/)
  const filtered = render(RequestOverview, { view: { ...view, filter: 'in_progress', visible: items.slice(1) }, plans: [], connected: true })
  assert.doesNotMatch(filtered, /아이콘 변경|문서 그룹 편집/)
})

test('workspace actions merge live waits with recorded blockers, keep each terminal identity and skip other workspaces', () => {
  const { workspaceActions, WorkspaceActions } = require('../src/renderer/WorkspaceActions')
  const { work, sessions } = fixture()
  const first = { ...sessions[0], agent: 'codex', agentState: 'waiting', agentWait: { kind: 'permission', since: 1 } }
  const second = { ...first, id: 'other', paneId: 'other-pane', agent: 'claude', agentWait: { kind: 'question', since: 2 } }
  const third = { ...first, id: 'free', name: 'Shell 3', taskId: undefined, agentWait: undefined }
  const local = [first, second, third, { ...first, id: 'idle', agentState: 'idle', agentWait: undefined },
    { ...first, id: 'dead', processStatus: 'exited' }]
  const all = local.concat({ ...first, id: 'elsewhere' })
  const actions = () => workspaceActions([work], local, all)
  work.open[0].sessionId = first.id
  work.open.push({ ...work.open[0], seq: 3, sessionId: 'elsewhere', summary: 'Outside request' })
  const html = render(WorkspaceActions, { works: [work], sessions: local, all })
  assert.match(html, /내가 할 일.*Confirm the new field.*답변 대기.*입력 대기/s)
  assert.doesNotMatch(html, /Outside request|권한 승인 대기/)
  assert.deepEqual(actions().map(a => a.sessionId), ['agent', 'other', 'free'])
  assert.match(actions()[0].title, /Client · UI agent · Codex/)
  assert.match(actions()[1].title, /Client · UI agent · Claude Code/)
  work.open = []
  assert.equal(actions()[0].label, '권한 승인 대기')
  first.agentState = 'running'
  delete first.agentWait
  assert.deepEqual(actions().map(a => a.sessionId), ['other', 'free'])
  work.open = [{ seq: 4, taskId: first.taskId, kind: 'question', sessionId: 'expired', summary: 'old' }]
  assert.equal(actions().find(a => a.event).sessionId, undefined)
  delete work.open[0].sessionId
  assert.equal(actions().find(a => a.event).sessionId, undefined)
})

test('successful delivery retires an old approval reminder and a new draft reopens review without reading its wording', () => {
  const { workspaceActions } = require('../src/renderer/WorkspaceActions')
  const { work, sessions } = fixture()
  const node = work.nodes[0]
  node.planStatus = 'draft'
  node.planRevision = 4
  const turn = { kind: 'turn', taskId: node.id, seq: 4, at: 4, action: 'Review this revision' }
  work.events.push(turn)
  const actions = () => workspaceActions([work], sessions, sessions)
  assert.deepEqual(actions().map(a => a.label), ['승인 대기', '계획 검토'])
  node.implementation = { seq: 5, planRevision: 4 }
  assert.deepEqual(actions().map(a => a.label), ['승인 대기'])
  node.implementation = undefined
  node.planStatus = 'confirmed'
  node.planBoundary = 6
  assert.deepEqual(actions().map(a => a.label), ['승인 대기'])
  node.planStatus = 'draft'
  node.planRevision = 7
  assert.deepEqual(actions().map(a => a.label), ['승인 대기', '계획 검토 · Rev. 7'])
  work.events.push({ ...turn, seq: 8, at: 8, action: 'Check new scope' })
  assert.equal(actions()[1].event.action, 'Check new scope')
})

test('older server delivery only applies to its exact plan revision and yields to a durable receipt', () => {
  const { withDelivery } = require('../src/renderer/useWork')
  const { work } = fixture()
  const root = work.nodes[0]
  root.ownPlan = { id: 'plan', revision: 4 }
  const receipt = { taskId: root.id, planId: 'plan', planRevision: 4, seq: 2 }
  assert.equal(withDelivery(work, receipt).nodes[0].implementation, receipt)
  assert.equal(root.implementation, undefined)
  assert.equal(withDelivery(work, { ...receipt, taskId: 'other' }), work)
  assert.equal(withDelivery(work, { ...receipt, planId: 'other' }), work)
  assert.equal(withDelivery(work, { ...receipt, planRevision: 3 }), work)
  root.implementation = { ...receipt, seq: 3 }
  assert.equal(withDelivery(work, receipt), work)
})

test('context isolates a selected phase and keeps decision rationale after unrelated request resolutions', () => {
  const { resumeNotes } = require('../src/renderer/resume')
  const { work } = fixture()
  const root = work.nodes[0]
  const decision = { seq: 4, taskId: 'api', kind: 'decision', reason: 'Keep server state' }
  work.nodes[1].lastDecision = decision
  work.events.push({ seq: 8, taskId: 'ui', kind: 'resolution', summary: 'Answered' },
    { seq: 9, taskId: 'ui', kind: 'progress', summary: 'Testing' })
  assert.equal(resumeNotes(work, root).decision, decision)
  const part = resumeNotes(work, root, { phases: [{ taskId: 'api' }] }, true)
  assert.equal(part.decision, decision)
  assert.equal(part.update.taskId, 'api')
  const unassigned = resumeNotes(work, root, { phases: [{ title: 'No owner yet' }] }, true)
  assert.deepEqual(unassigned.recent, [])
  assert.equal(unassigned.decision, undefined)
})

test('a return to Context distinguishes completed workers from failing and unrun integration checks', () => {
  const { ContextPanel } = require('../src/renderer/Activity')
  const { StageSummary } = require('../src/renderer/Details')
  const { work, sessions } = fixture()
  const node = work.nodes[0]
  work.open = []
  work.nodes[2].status = 'completed'
  node.next = 'Old next step'
  const tests = ['passed', 'failed', 'not_run', 'stale', 'skipped'].map((status, index) =>
    ({ id: 'test' + index, taskId: node.id, planTaskId: node.id, level: 'integration', name: 'flow' + index, status }))
  const plan = { id: 'plan', taskId: node.id, revision: 69, status: 'confirmed', tests,
    phases: work.nodes.slice(1).map(n => ({ id: n.id, title: n.title, taskId: n.id, status: 'pending' })),
    prs: [{ commits: [{ id: 'save', status: 'completed' }] }] }
  work.checks = tests
  const props = { node, work, sessions, plan }
  const header = render(StageSummary, props)
  assert.match(header, /통합 테스트.*실패 1건 확인/)
  assert.doesNotMatch(header, /Old next step|진행 대기/)
  const html = render(ContextPanel, props)
  assert.match(html, /구현.*2 \/ 2.*커밋.*1 \/ 1.*통합 테스트.*1 \/ 5/s)
  assert.match(html, /통과 1.*실패 1.*재검증 1.*미실행 1.*건너뜀 1/)
  assert.doesNotMatch(html, /내가 할 일/)
})

test('a reused terminal or a sibling workspace cannot take over an old approval or direct reply', () => {
  const { workspaceActions } = require('../src/renderer/WorkspaceActions')
  const { ContextPanel } = require('../src/renderer/Activity')
  const { sessions, work } = fixture()
  const selected = { ...sessions[0], agent: 'claude', conversationRef: 'current', agentState: 'waiting' }
  const base = { taskId: selected.taskId, workspaceId: 'here', sessionId: selected.id, conversationRef: 'current' }
  work.open = [
    { ...base, kind: 'approval', seq: 1, summary: 'Old request', conversationRef: 'old' },
    { ...base, kind: 'approval', seq: 2, summary: 'Other workspace', workspaceId: 'there', sessionId: 'closed' },
  ]
  work.events = [
    { ...base, seq: 3, kind: 'turn', question: 'Active?', summary: 'Current answer', action: 'Current reminder' },
    { ...base, seq: 4, kind: 'turn', question: 'Previous?', summary: 'Previous answer', action: 'Stale reminder', conversationRef: 'old' },
  ]
  const actions = workspaceActions([work], [selected], [selected], undefined, 'here')
  assert.equal(actions.find(a => a.event?.seq === 1)?.sessionId, undefined)
  assert.equal(actions.some(a => a.event?.seq === 2), false)
  assert.equal(actions.some(a => a.id === 'wait-' + selected.id), true)
  assert.equal(actions.some(a => a.event?.seq === 3), true)
  assert.equal(actions.some(a => a.event?.seq === 4), false)
  const html = render(ContextPanel, { work, node: work.nodes[2], sessions: [selected], selected, workspaceId: 'here' })
  assert.match(html, /Current answer/)
  assert.doesNotMatch(html, /Previous answer|Other workspace/)
})

test('u-card: scoped controls, independent question entries and original terminal fallback', () => {
  const { AgentRequest } = require('../src/renderer/AgentRequest')
  const card = { paneId: 'pane', name: 'API 작업자', ref: 'opaque', kind: 'command', own: false,
    details: ['echo <script>', '실행 경로 · /work'], decisions: ['accept', 'decline'], blocking: true }
  const show = overrides => render(AgentRequest, { card: { ...card, ...overrides }, active: true })
  const command = show({})
  assert.match(command, /API 작업자 에이전트에서 요청/)
  assert.match(command, /echo &lt;script&gt;/)
  assert.match(command, /작업자 탭 열기/)
  assert.match(command, /한 번 허용/)
  assert.doesNotMatch(command, /취소|opaque|<script>/)
  const sending = show({ sending: true })
  assert.match(sending, /응답 전송 중/)
  assert.match(sending, /data-decision="accept" disabled/)
  assert.match(show({ kind: 'permissions' }), /이번 턴만 허용/)
  const form = show({ kind: 'questions', decisions: undefined, blocking: false, details: [], questions: [
    { title: '옵션', options: [{ label: 'A' }, { label: 'B' }], free: false },
    { title: '직접 답변', options: [], free: true },
  ] })
  assert.match(form, /작업 계속 중/)
  assert.equal(form.match(/type="radio"/g).length, 2)
  assert.equal(form.match(/<textarea/g).length, 1)
  assert.doesNotMatch(form, /checked=|승인/)
  assert.match(form, /data-decision="answer" disabled/)
  const fallback = show({ own: true, kind: 'terminal', decisions: undefined, details: [] })
  assert.match(fallback, /터미널 열기/)
  assert.doesNotMatch(fallback, /data-decision|허용|성공/)
})

test('main chat keeps worker actions separate from a previous turn completion', t => {
  global.window = { munni: { quick: { isWindow: false } } }
  t.after(() => { delete global.window })
  const { ChatRows, ChatStatus } = require('../src/renderer/QuickChat')
  const { chatRows } = require('../src/shared/chat-rows')
  const { sessions: [session] } = fixture()
  const question = { kind: 'async', ref: 'q', name: 'UI', details: [], blocking: false, own: false,
    questions: [{ title: '색상?', options: [], free: true }] }
  const approval = { kind: 'command', ref: 'opaque-approval', paneId: 'worker', at: 400, name: 'UI', blocking: true, own: false,
    details: ['npm test', '테스트 실행', '실행 경로 · /repo'], decisions: ['accept', 'decline'] }
  const show = (requests, activity = [], changes = {}) => {
    const chat = { state: 'done', messages: [], requests, activity, ...changes }
    const { rows } = chatRows(chat)
    return render(ChatRows, { rows, label: 'Codex', active: true }) + render(ChatStatus, { rows, session, chat })
  }
  for (const cards of [[question, approval], [question], [approval]]) {
    const html = show(cards)
    assert.doesNotMatch(html, /작업 완료/)
    if (cards.includes(question)) assert.match(html, /chat-question.*색상\?.*답변 보내기/s)
    if (cards.includes(approval)) {
      assert.match(html, /chat-approval.*data-chat-item="approval\/worker\/400".*UI.*명령 실행.*작업자 탭 열기.*<pre.*npm test.*테스트 실행.*실행 경로 · \/repo.*한 번 허용.*거절/s)
      assert.doesNotMatch(html, /opaque-approval/)
      assert.equal(html.match(/npm test/g).length, 1)
    }
  }
  assert.match(show([{ ...approval, own: true, name: '메인', sending: true }]),
    /메인 에이전트에서 요청.*터미널 열기.*data-decision="accept" disabled.*응답 전송 중/s)
  const fallback = show([{ ...approval, kind: 'terminal', details: [], decisions: undefined }])
  assert.match(fallback, /터미널 확인 필요.*작업자 탭 열기/s)
  assert.doesNotMatch(fallback, /한 번 허용|거절/)
  assert.match(show([approval], [], { historyError: true }), /이력을 불러오지 못했어요/)
  assert.match(show([]), /작업 완료/)
  const done = { kind: 'completed', name: 'UI', title: '테마 수정', key: 'first', at: 100 }
  assert.match(show([question], [done]), /UI · 작업 완료.*테마 수정.*색상\?/s)
  assert.equal(show([], [done]).match(/작업 완료/g).length, 1)
  const answered = { kind: 'answered', key: 'q', name: 'UI', at: 200, own: false, titles: ['색상?'] }
  // A reply can be acknowledged before the worker's next turn starts.
  assert.doesNotMatch(show([], [answered]), /작업 완료/)
  const resumed = show([], [done, answered], { workerRunning: true })
  assert.match(resumed, /UI · 작업 완료.*테마 수정.*답변 완료.*색상\?/s)
  assert.equal(resumed.match(/작업 완료/g).length, 1)
  // An approval-only turn has no question row to suppress the old status.
  assert.doesNotMatch(show([], [], { workerRunning: true }), /작업 완료/)
  assert.match(show([], [], { workerRunning: true, historyError: true }), /이력을 불러오지 못했어요/)
  assert.match(show([], [answered], { state: 'running', workerRunning: true }), /작업 중/)
  assert.match(show([], [answered], { messages: [{ role: 'assistant', text: '끝', at: 300 }] }), /작업 완료/)
  assert.match(show([], [{ ...answered, own: true }]), /작업 완료/)
})

test('u-card: hide only the matching visible live alert and retain separate Task questions', () => {
  const { workspaceActions } = require('../src/renderer/WorkspaceActions')
  const { work, sessions } = fixture()
  const agent = { ...sessions[0], paneId: 'worker', agent: 'codex', agentState: 'waiting' }
  const peer = { ...agent, id: 'peer', paneId: 'other', taskId: 'api' }
  const rows = [agent, peer]
  const list = () => workspaceActions([work], rows, rows, undefined, 'group', new Set(['worker']))
  work.open = []
  assert.deepEqual(list().map(row => row.sessionId), ['peer'])
  work.open = [{ kind: 'question', taskId: agent.taskId, sessionId: agent.id, summary: '별도 질문', seq: 3 }]
  assert.ok(list().some(row => row.event?.summary === '별도 질문'))
})
