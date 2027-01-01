const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
require('./helpers/register-renderer.cjs')
const { createElement } = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

const { executionRows, plannedAgents, stepState, treeEdges } = require('../src/renderer/plan-tree')
const { TreeView } = require('../src/renderer/TreeView')
const { useDev } = require('../src/renderer/useDev')

function fixture() {
  const root = { id: 'root', title: '계획', status: 'in_progress', waitingFor: [] }
  const worker = { taskId: 'task-a', dependsOn: [], role: 'API', commitIds: [], files: [] }
  const child = { ...root, id: worker.taskId, parentTaskId: root.id, title: 'API 구현', worker }
  const work = { rootId: root.id, nodes: [root, child], open: [], checks: [], events: [], cursor: 0 }
  const plan = {
    id: 'mock-plan', taskId: root.id, revision: 1, status: 'confirmed', workers: [worker], tests: [], prs: [],
    history: [], updatedAt: 1,
    groups: [
      { id: 'api', title: '서버', phaseIds: ['a', 'b', 'm'], mergePhaseId: 'm' },
      { id: 'ui', title: '화면', phaseIds: ['c', 'd'] },
    ],
    phases: [
      { id: 'a', taskId: 'task-a', dependsOn: ['b'] },
      { id: 'b', dependsOn: [] },
      { id: 'm', dependsOn: ['a', 'b'] },
      { id: 'c', dependsOn: ['a'] },
      { id: 'd', dependsOn: ['m'] },
      { id: 'free', dependsOn: ['c', 'd'] },
    ].map(p => ({ ...p, status: 'pending', title: p.id })),
  }
  return { work, plan, planned: plannedAgents(plan, work), tabId: 'tab', sessions: [], connected: true, selected: 'root' }
}

const rowsOf = ({ work, planned, plan }) => executionRows(work.nodes.slice(1), planned, plan).rows
const ids = rows => rows.map(row => row.map(step => step.id))

test('a parallel branch stays under its own prerequisites until the final join', () => {
  const { alignBranches } = require('../src/renderer/TreeLinks')
  const points = new Map()
  const row = (index, ids) => ids.forEach((id, i) => points.set(id, {
    row: index, halfWidth: 150, x: 920 + 300 * (i - (ids.length - 1) / 2),
  }))
  row(0, ['02', '03', '04', '05', '08', '09'])
  row(1, ['06'])
  row(2, ['07'])
  row(3, ['10'])
  const edges = [
    { from: '02', to: '06' },
    ...['05', '03', '06', '04'].map(from => ({ from, to: '07' })),
    ...['07', '08', '09'].map(from => ({ from, to: '10' })),
  ]
  const shifts = alignBranches(points, edges, 1800)
  assert.deepEqual([...shifts], [['06', -750], ['07', -300]])
  assert.equal(points.get('06').x, points.get('02').x)
  assert.equal(points.get('07').x, (points.get('06').x + points.get('05').x) / 2)
  assert.equal(points.get('10').x, 920)
  row(1, ['06'])
  row(2, ['07'])
  points.get('06').halfWidth = 200
  assert.equal(alignBranches(points, edges, 1800).get('06'), -700)
})

test('long parallel prerequisites stay separate until the destination and skirt expanded branches', () => {
  const { treeWires } = require('../src/renderer/TreeLinks')
  const points = new Map([
    ['04', { row: 1, x: 430, halfWidth: 150, top: 100, bottom: 270 }],
    ['05', { row: 1, x: 730, halfWidth: 150, top: 100, bottom: 290 }],
    ['08', { row: 1, x: 1030, halfWidth: 150, top: 100, bottom: 280 }],
    ['09', { row: 1, x: 1330, halfWidth: 150, top: 100, bottom: 310 }],
    ['06', { row: 2, x: 580, halfWidth: 175, top: 364, bottom: 564 }],
    ['07', { row: 3, x: 580, halfWidth: 150, top: 618, bottom: 708 }],
    ['10', { row: 4, x: 580, halfWidth: 150, top: 762, bottom: 852 }],
  ])
  const edges = [
    ...['04', '05', '06'].map(from => ({ from, to: '07' })),
    ...['07', '08', '09'].map(from => ({ from, to: '10' })),
  ]
  const wires = treeWires(points, edges, 1500)
  assert.match(wires[0].d, /V322 H405 V594/)
  assert.match(wires[1].d, /V322 H755 V594/)
  assert.deepEqual(wires.slice(3).map(w => w.d), [
    'M580 708 V738 H580 V756', 'M1030 280 V738 H580 V756', 'M1330 310 V738 H580 V756',
  ])
  assert.deepEqual([...new Set(wires.map(w => w.join))], [594, 738])
  points.get('06').halfWidth = 150
  assert.equal(treeWires(points, edges, 1500)[0].d, 'M430 270 V594 H580 V612')
})

test('groups contract external edges but retain real mixed worker and phase edges inside', () => {
  const props = fixture()
  const rows = rowsOf(props)
  assert.deepEqual(ids(rows), [['group/api'], ['group/ui'], ['phase/free']])
  assert.deepEqual(treeEdges(rows), [
    { to: 'group/api' }, { from: 'group/api', to: 'group/ui' }, { from: 'group/ui', to: 'phase/free' },
  ])
  const inner = rows[0][0].group.schedule.rows
  assert.deepEqual(ids(inner), [['task-a', 'phase/b'], ['phase/m']])
  assert.equal(inner[1][0].merge, true)
  assert.deepEqual(inner[1][0].deps, ['task-a', 'phase/b'])
  assert.deepEqual(ids(rows[1][0].group.schedule.rows), [['phase/c', 'phase/d']])
  assert.deepEqual(treeEdges(rows[1][0].group.schedule.rows), [{ to: 'phase/c' }, { to: 'phase/d' }])

  props.plan.phases[5].dependsOn = []
  props.plan.phases[1].dependsOn = ['free']
  assert.deepEqual(ids(rowsOf(props)), [['phase/free'], ['group/api'], ['group/ui']])
})

test('linking a phase switches its prerequisites and updates planned dependents without duplicating cards', () => {
  const props = fixture()
  const unlinked = { ...props, work: { ...props.work, nodes: props.work.nodes.slice(0, 1) },
    plan: { ...props.plan, workers: [], phases: props.plan.phases.map(p => ({ ...p, taskId: undefined })) } }
  unlinked.planned = plannedAgents(unlinked.plan, unlinked.work)
  const before = rowsOf(unlinked)[0][0].group.schedule.rows
  assert.deepEqual(ids(before), [['phase/b'], ['phase/a'], ['phase/m']])
  assert.deepEqual(before[2][0].deps, ['phase/a', 'phase/b'])
  const after = rowsOf(props)[0][0].group.schedule.rows
  assert.deepEqual(ids(after), [['task-a', 'phase/b'], ['phase/m']])
  assert.deepEqual(after[1][0].deps, ['task-a', 'phase/b'])
})

test('group status prioritizes prompts and blocking over running and requires every member to finish', () => {
  const props = fixture()
  const group = rowsOf(props)[0][0]
  const waiting = new Map([['task-a', '승인 대기']])
  const status = () => stepState(group, waiting).status
  assert.equal(status(), 'waiting')
  waiting.clear()
  assert.equal(status(), 'in_progress')
  props.planned[0].status = 'blocked'
  assert.equal(status(), 'blocked')
  props.work.nodes[1].status = props.planned[0].status = 'completed'
  assert.equal(status(), 'pending')
  props.planned[1].status = 'completed'
  assert.equal(status(), 'completed')
})

// Capture real React callbacks during server rendering. Remounting between
// clicks also checks the preference used when returning from a terminal.
function renderer(t, props) {
  const storage = new Map()
  global.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }
  t.after(() => { delete global.localStorage })
  const runtime = require('react/jsx-runtime')
  const buttons = []
  for (const key of ['jsx', 'jsxs']) {
    const original = runtime[key]
    t.mock.method(runtime, key, (type, props, ...rest) => {
      if (type === 'button') buttons.push(props)
      return original(type, props, ...rest)
    })
  }
  const render = () => {
    buttons.length = 0
    return renderToStaticMarkup(createElement(TreeView, props))
  }
  const click = label => {
    const button = buttons.find(b => b.children === label || b.title === label || b['data-step'] === label ||
      (['tree-group-toggle', 'repository-toggle'].some(name => b.className?.includes(name)) && b.title.startsWith(label)))
    assert.ok(button && !button.disabled, label)
    button.onClick()
    return render()
  }
  return { storage, render, click }
}

test('the skill groups multiple PRs by repository without creating a cycle when work returns to the editor', t => {
  const { PlanStore } = require('../dist/runtime/server/plan-store')
  const { TaskStore } = require('../dist/runtime/server/task-store')
  const { groupPlan } = require('../src/renderer/plan-tree')
  const dir = mkdtempSync(join(tmpdir(), 'munni-repository-tree-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const tasks = new TaskStore(join(dir, 'tasks.json'))
  const { id } = tasks.create({ title: '저장 결과 표시', projectId: dir })
  const plans = new PlanStore(join(dir, 'plans'), tasks, () => {})
  const skill = readFileSync(join(__dirname, '../skills/munni-terminal/SKILL.md'), 'utf8')
  const example = JSON.parse(skill.split('### Group the tree by repository')[1].split('```json\n')[1].split('\n```')[0])
  const prs = example.phases.map(p => ({
    id: 'pr-' + p.id, title: p.title, purpose: p.title, scope: p.id,
    repository: ['parse', 'persist'].includes(p.id) ? 'notes-api' : 'editor',
    commits: [{ id: p.commitIds[0], message: p.title, purpose: p.title, changes: [p.title], plannedFiles: [p.id + '.ts'] }],
  }))
  const plan = plans.update(id, { ...example, goal: '저장 결과 표시', approach: '서식 보존', prs, tests: [] })
  const work = { rootId: id, nodes: [tasks.get(id)] }
  const { rows, labels } = executionRows([], plannedAgents(plan, work), plan)
  assert.deepEqual(ids(rows), [['group/examples'], ['group/storage'], ['group/feedback']])
  assert.deepEqual([...labels.values()], ['01', '02', '03'])
  assert.deepEqual(ids(rows[1][0].group.schedule.rows), [['phase/parse'], ['phase/persist']])
  const server = groupPlan(plan, plan.groups[1])
  assert.equal(server.goal, 'notes-api · 저장 형식을 지원한다')
  assert.deepEqual(server.prs.map(pr => pr.id), ['pr-parse', 'pr-persist'])
  const tree = executionRows([], plannedAgents(plan, work), plan, 'repositories')
  assert.deepEqual(tree.repositories.map(c => [c.title, c.members.map(s => s.id)]), [
    ['editor', ['phase/fixture', 'phase/display']], ['notes-api', ['phase/parse', 'phase/persist']],
  ])
  assert.deepEqual(ids(tree.rows), [['phase/fixture'], ['phase/parse'], ['phase/persist'], ['phase/display']])
  const edges = treeEdges(tree.rows, ['integration', 'dev'], tree.repositories)
  assert.deepEqual(edges.slice(2), [
    { from: 'phase/fixture', to: 'phase/parse' }, { from: 'phase/parse', to: 'phase/persist' },
    { from: 'phase/persist', to: 'phase/display' }, { from: 'phase/display', to: 'integration' },
    { from: 'integration', to: 'dev' },
  ])
  const assigned = plans.confirm(id, plan.revision, true)
  assert.deepEqual(assigned.groups, plan.groups)
  assert.deepEqual(assigned.workers.map(w => w.commitIds), example.phases.map(p => p.commitIds))
  assert.deepEqual(assigned.workers.at(-1).dependsOn, [assigned.phases[2].taskId])
  const nodes = assigned.workers.map(worker => ({ ...tasks.get(worker.taskId), worker }))
  const live = executionRows(nodes, [], assigned, 'repositories')
  assert.deepEqual(live.repositories.map(c => c.members.map(m => live.labels.get(m.id))), [['01', '04'], ['02', '03']])
  assert.deepEqual(ids(live.rows), assigned.phases.map(p => [p.taskId]))
})

test('repository membership uses explicit destinations and keeps ambiguous work visible once', () => {
  const { plan, work } = fixture()
  plan.groups[0].repository = '/project/api'
  plan.groups[0].title = 'client · 작업'
  plan.groups[1].repository = '/project/api'
  plan.groups[1].prId = 'repo-pr'
  plan.prs = [{ id: 'repo-pr', repository: 'team/service', commits: [] }]
  const schedule = () => executionRows(work.nodes.slice(1), plannedAgents(plan, work), plan, 'repositories')
  const initial = schedule()
  assert.deepEqual(initial.repositories.map(c => c.title), ['team/service', '저장소 미지정'])
  assert.deepEqual(initial.repositories[0].members.map(s => s.id), ['task-a', 'phase/b', 'phase/m', 'phase/c', 'phase/d'])
  assert.equal(initial.repositories[0].members[2].merge, true)
  plan.phases[5].title = 'team/service · client'
  plan.phases[5].commitIds = ['one', 'two']
  plan.prs.push(...['one', 'two'].map(id => ({ id, repository: id + '/client', commits: [{ id, changes: [] }] })))
  const mixed = schedule()
  assert.deepEqual(mixed.repositories.map(c => c.title), ['team/service', '여러 저장소'])
  assert.deepEqual(mixed.repositories[1].members.map(m => m.id), ['phase/free'])
  assert.equal(mixed.repositories.flatMap(c => c.members).length, 6)
})

test('repository toggles preserve task targets and original review groups remain accessible', t => {
  const props = fixture()
  props.plan.groups[0].repository = '/repo/api'
  props.plan.groups[1].repository = '/repo/api'
  props.plan.phases[1].tabTitle = '인증 처리'
  const inspected = []
  props.inspect = id => inspected.push(id)
  const { click, render } = renderer(t, props)
  const open = render()
  assert.equal(open.match(/data-repository="repository\/\/repo\/api"/g).length, 1)
  assert.match(open, /data-step="task-a".*Codex 모델/)
  assert.doesNotMatch(open, /tree-group-toggle/)
  const folded = click('/repo/api')
  assert.match(folded, /repo-step.*data-step="phase\/b".*인증 처리/)
  assert.match(folded, /data-step="phase\/free".*Codex 모델/)
  assert.deepEqual(inspected, [])
  const review = click('계획 그룹별 보기')
  assert.match(review, /data-step="group\/api".*data-step="group\/ui"/)
  assert.match(click('저장소별 보기'), /repo-step/)
  assert.match(click('phase/b'), /data-step="task-a".*Codex 모델/)
  assert.deepEqual(inspected, ['phase/b'])
  assert.doesNotMatch(click('전체 접기'), /Codex 모델/)
  assert.doesNotMatch(click('전체 펼치기'), /repo-step/)
})

test('single-member groups keep the saved title verbatim and display the Munni number separately', t => {
  const { groupPlan } = require('../src/renderer/plan-tree')
  const { PlanPanel } = require('../src/renderer/PlanPanel')
  const props = fixture()
  const group = props.plan.groups[1]
  const phase = props.plan.phases[3]
  group.phaseIds = [phase.id]
  group.title = phase.title = 'P4 · 저장 실패 복구'
  phase.summary = '실패 시 문서를 복구한다'
  props.planned = plannedAgents(props.plan, props.work)
  props.inspect = () => {}
  const { click, render } = renderer(t, props)
  const closed = render()
  assert.match(closed, /aria-label="02 · P4 · 저장 실패 복구 · 대기"/)
  const open = click('P4 · 저장 실패 복구')
  assert.equal(open.match(/class="step-number"/g).length, closed.match(/class="step-number"/g).length)
  assert.equal(open.match(/<strong>P4 · 저장 실패 복구<\/strong>/g).length, 1)
  assert.match(open, /aria-expanded="true"[^>]*><span class="node-label">[^]*?저장 실패 복구<\/strong><\/span><\/button>/)
  assert.match(open, /data-step="phase\/c".*하위 에이전트.*배정 대기.*Codex 모델/)
  const panel = renderToStaticMarkup(createElement(PlanPanel, {
    ...props, plan: groupPlan(props.plan, group), group, taskId: props.work.rootId,
  }))
  assert.match(panel, /<h3>P4 · 저장 실패 복구<\/h3>.*실패 시 문서를 복구한다/)
  assert.doesNotMatch(panel, /Task order/)
  assert.equal(phase.title, 'P4 · 저장 실패 복구')
  props.planned.find(s => s.id === 'phase/c').title = 'P4 · 문서 복원'
  props.work.nodes[1].title = 'P1 · API 구현'
  assert.match(render(), /<strong>P4 · 문서 복원<\/strong>/)
  assert.match(click('서버'), /<strong>P1 · API 구현<\/strong>/)
})

test('group toggles persist independently and preserve worker controls, feedback and terminal navigation', t => {
  const props = fixture()
  const inspected = [], opened = []
  props.inspect = id => inspected.push(id)
  props.open = id => opened.push(id)
  props.work.open.push({ taskId: 'task-a', kind: 'approval', summary: '확인 요청' })
  props.sessions.push({ id: 'session', taskId: 'task-a', agent: 'codex', processStatus: 'running', name: 'Mock' })
  const { storage, render, click } = renderer(t, props)
  storage.set('munni.planReview.mock-plan', JSON.stringify({ comments: [{ section: 'phase/b', revision: 1 }], sent: [] }))
  const closed = render()
  assert.doesNotMatch(closed, /data-step="task-a"|data-step="phase\/c"/)
  assert.match(closed, /tree-group-toggle progress-waiting has-feedback.*서버 · 승인 대기.*의견 1개/)
  assert.match(closed, /data-step="phase\/free"/)
  const one = click('서버')
  assert.deepEqual(inspected, ['group/api'])
  assert.match(one, /data-step="task-a".*Open Mock.*Codex 모델.*계획 보기/)
  assert.match(one, /data-step="phase\/m" data-row="1".*>병합<.*01 \+ 02 완료 후 시작/)
  assert.doesNotMatch(one, /data-step="phase\/c"/)
  click('Open Mock')
  assert.deepEqual(opened, ['session'])
  const both = click('화면')
  assert.match(both, /data-step="task-a".*data-step="phase\/c"/)
  assert.equal((both.match(/data-step="task-a"/g) ?? []).length, 1)
  props.tabId = 'other'
  assert.doesNotMatch(render(), /data-step="task-a"/)
  props.tabId = 'tab'
  props.sessions = []
  props.resumableTasks = ['task-a']
  assert.match(render(), /API 구현 터미널 재연결/)
  assert.doesNotMatch(click('전체 접기'), /data-step="task-a"|data-step="phase\/c"/)
  assert.match(click('전체 펼치기'), /data-step="task-a".*data-step="phase\/c"/)
  assert.match(click('서버'), /data-step="phase\/c"/)
  assert.doesNotMatch(render(), /data-step="task-a"/)
})

test('Dev follows all terminal steps or root integration checks exactly once, including without groups', t => {
  const props = fixture()
  const inspected = []
  props.inspect = id => inspected.push(id)
  const { render, click } = renderer(t, props)
  assert.match(render(), /data-step="dev:root".*Dev 환경 배포 및 테스트/)
  click('dev:root')
  assert.deepEqual(inspected, ['dev:root'])
  props.devStatus = '준비 중'
  props.plan.dev = {}
  props.plan.phases[5].dependsOn = []
  assert.deepEqual(treeEdges(rowsOf(props), ['dev:root']).slice(-2), [
    { from: 'phase/free', to: 'dev:root' }, { from: 'group/ui', to: 'dev:root' },
  ])
  assert.match(render(), /data-row="2" data-step="dev:root".*Dev 환경 배포 및 테스트.*준비 중/)
  props.work.checks.push({ level: 'integration', planTaskId: 'root', status: 'passed' })
  assert.deepEqual(treeEdges(rowsOf(props), ['integration:root', 'dev:root']).at(-1),
    { from: 'integration:root', to: 'dev:root' })
  assert.match(render(), /Integration tests.*data-row="3" data-step="dev:root"/)
  click('dev:root')
  assert.deepEqual(inspected, ['dev:root', 'dev:root'])
  delete props.plan.groups
  const legacy = render()
  assert.doesNotMatch(legacy, /전체 펼치기|tree-group-toggle/)
  assert.equal(legacy.match(/Dev 환경 배포 및 테스트/g).length, 1)
  delete props.plan.dev
  assert.match(render(), /Integration tests.*data-step="dev:root"/)
})

test('a root without workers or a plan still offers Dev, even offline', t => {
  const props = fixture()
  props.work.nodes = props.work.nodes.slice(0, 1)
  props.planned = []
  props.plan = null
  props.connected = false
  props.inspect = id => { props.selected = id }
  const { render, click } = renderer(t, props)
  assert.deepEqual(treeEdges([], ['dev:root']), [{ to: 'dev:root' }])
  assert.match(render(), /data-row="0" data-step="dev:root"/)
  assert.match(click('dev:root'), /data-step="dev:root" aria-pressed="true"/)
})

test('Tree disables implementation for finished tasks regardless of draft or pending tests and re-enables reopened work', () => {
  const props = fixture()
  const { plan, work } = props
  props.sessions = [{ taskId: 'root', id: 'main', processStatus: 'running', agent: 'codex', agentState: 'idle' }]
  work.nodes[1].status = 'completed'
  for (const phase of plan.phases) if (!phase.taskId) phase.status = 'completed'
  work.checks.push({ id: 'it', planTaskId: 'root', taskId: 'root', status: 'failed', level: 'integration' })
  const render = () => renderToStaticMarkup(createElement(TreeView, props))
  for (const status of ['confirmed', 'draft']) {
    plan.status = status
    const html = render()
    assert.match(html, /구현 완료/)
    assert.match(html, /<button[^>]+disabled=""[^>]+이미 구현이 완료된 계획이에요.*?계획대로 구현/s)
  }
  work.nodes[1].status = 'pending'
  assert.match(render(), /<button type="button" class="preferred" title="현재 버전을 승인하고/)
  work.nodes[1].status = 'completed'
  plan.phases[1].status = 'pending'
  assert.match(render(), /<button type="button" class="preferred" title="현재 버전을 승인하고/)
})

test('the Dev panel explains missing configuration and preserves deployment checks once configured', () => {
  const props = fixture()
  const { plan, work } = props
  function View({ source, selected, connected }) {
    const { label, panel } = useDev(source, selected, connected, [], work)
    return createElement('section', null, label, panel)
  }
  const view = (source, selected = true, connected = true) =>
    renderToStaticMarkup(createElement(View, { source, selected, connected }))
  assert.match(view({ plan }, false), /^<section>설정 필요<\/section>$/)
  const setup = view({ plan })
  assert.match(setup, /설정 필요.*Dev 환경 배포 및 테스트.*구현 계획의 dev 항목.*Docker Compose.*worktree/s)
  assert.doesNotMatch(setup, /배포 실행|변경 재조회|dev-link/)
  assert.match(view({ plan: { ...plan, groups: undefined } }), /munni plan dev-link/)
  assert.match(view({ plan: null }), /계획 필요/)
  assert.match(view(undefined), /불러오는 중/)
  assert.match(view({ error: 'failed' }), /조회 실패.*role="alert"/)
  assert.match(view(undefined, true, false), /연결 끊김.*다시 연결/)
  const configured = view({ plan: { ...plan, dev: { project: 'demo', services: [], scenarios: [] } } })
  assert.match(configured, /작업 완료 대기.*demo/)
  assert.doesNotMatch(configured, /설정 필요|배포 실행/)
  const dev = { project: 'demo', services: [], scenarios: [] }
  const tests = [{ id: 'flow', name: 'Flow', level: 'integration' }]
  const finished = { ...plan, dev, tests, phases: plan.phases.map(p => ({ ...p, status: 'completed' })) }
  work.nodes[1].status = 'completed'
  for (const status of ['draft', 'confirmed']) {
    const panel = view({ plan: { ...finished, status } })
    assert.match(panel, /변경 재조회/)
    assert.doesNotMatch(panel, /확정|테스트 통과 대기/)
  }
  const waiting = view({ plan: { ...finished, status: 'draft', tests: [{ id: 'unit', level: 'unit', name: 'Save' }] } })
  assert.match(waiting, /변경 재조회/)
  assert.doesNotMatch(waiting, /테스트 통과 대기/)
})

test('the selected group scopes the Plan, Tests and PR list while keeping stable phase IDs', () => {
  const { groupPlan } = require('../src/renderer/plan-tree')
  const { plan } = fixture()
  plan.dev = { project: 'test' }
  plan.tests.push({ id: 'check-a', taskId: 'task-a', type: 'unit' }, { id: 'goal-check', type: 'integration' })
  plan.phases[0].commitIds = ['commit-a']
  plan.phases[3].commitIds = ['commit-c']
  plan.prs = [{ id: 'pr-one', commits: [{ id: 'commit-a' }] }, { id: 'pr-two', commits: [{ id: 'commit-c' }] }]
  const scoped = groupPlan(plan, plan.groups[0])
  assert.equal(scoped.goal, '서버')
  assert.deepEqual(scoped.phases.map(p => p.id), ['a', 'b', 'm'])
  assert.deepEqual(scoped.tests.map(t => t.id), ['check-a'])
  assert.deepEqual(scoped.prs.map(p => p.id), ['pr-one'])
  assert.equal(scoped.dev, undefined)
  assert.equal(plan.phases.length, 6)
})
