const test = require('node:test')
const assert = require('node:assert/strict')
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
      (b.className?.includes('tree-group-toggle') && b.title.startsWith(label)))
    assert.ok(button && !button.disabled, label)
    button.onClick()
    return render()
  }
  return { storage, render, click }
}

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
