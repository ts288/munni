const test = require('node:test')
const assert = require('node:assert/strict')
require('./helpers/register-renderer.cjs')
const { createElement } = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

// Render the same TSX as Electron without starting a window or connecting to a user's server.
const { SessionsSidebar, TerminalTabButton } = require('../src/renderer/Sidebars')
const { TerminalTabStrip, dropIndex } = require('../src/renderer/TerminalTabStrip')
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

test('sidebar selection is independent from the agent state and workspace priority', () => {
  const { sessions } = fixture()
  sessions[0].agent = 'codex'
  sessions.push({ ...sessions[0], id: 'second', paneId: 'q', agent: 'claude' })
  const tabs = [{ id: 'w', name: 'Work', primarySessionId: 'agent', pages: sessions.map(s =>
    ({ kind: 'terminal', id: s.paneId, sessionId: s.id })) }]
  const states = () => [...render(SessionsSidebar, { sessions, tabs, active: 'agent', activeTab: tabs[0],
    families: new Map(), connection: 'connected' }).matchAll(/status-dot agent-(\w+)/g)].map(m => m[1])
  assert.deepEqual(states(), ['idle', 'idle', 'idle'])
  sessions[0].agentState = 'running'
  assert.deepEqual(states(), ['running', 'running', 'idle'])
  sessions[1].agentState = 'done'
  assert.deepEqual(states(), ['done', 'running', 'done'])
  sessions[0].agentState = 'waiting'
  assert.deepEqual(states(), ['waiting', 'waiting', 'done'])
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
