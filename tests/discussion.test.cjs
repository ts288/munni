const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { DiscussionStore } = require('../dist/runtime/server/discussion-store')
const { discussionPath } = require('../dist/runtime/shared/discussion')
require('./helpers/register-renderer.cjs')
const { createElement } = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const { DiscussionMap, DiscussionPath, branchLayout, quoteBranch } = require('../src/renderer/Discussion')
const { DetailSidebar } = require('../src/renderer/Details')
const { treeProgress } = require('../src/renderer/plan-tree')
const { ContextPanel } = require('../src/renderer/Activity')
const { SessionsSidebar } = require('../src/renderer/Sidebars')
const render = (component, props) => renderToStaticMarkup(createElement(component, props))

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'munni-discussion-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, store: new DiscussionStore(root) }
}
const node = (id, parentId, title = id) => ({ id, parentId, kind: parentId ? '대안' : '목표', title,
  summary: ['- - 이력 조회로는 승인할 수 없음'], details: [{ title: '제약', items: ['요청을 보낸 서버로만 응답'] }] })

test('discussion keeps versions and the current branch in its original worktree across restarts', t => {
  const { root, store } = fixture(t)
  const goal = { node: node('goal', null, '채팅에서 승인') }
  const a = store.update('A', '/left', 0, goal)
  const b = store.update('B', '/left', 0, goal)
  const c = store.update('C', '/right', 0, goal)
  assert.equal(a.worktreeId, b.worktreeId)
  assert.notEqual(a.worktreeId, c.worktreeId)
  store.update('A', '/left', 1, { node: node('shared', 'goal', '공유') })
  const changed = { ...node('shared', 'goal', '공유 보류'), kind: '보류' }
  store.update('A', '/worker', 2, { node: changed, reason: '메인 간 간섭 우려' })
  const saved = store.update('A', '/worker', 3, { currentId: 'goal' })
  assert.equal(saved.worktreeId, a.worktreeId)
  assert.equal(saved.history[0].previous.title, '공유')
  assert.equal(saved.history[0].reason, '메인 간 간섭 우려')
  assert.equal(saved.currentId, 'goal')
  const restored = new DiscussionStore(root)
  assert.deepEqual(restored.show('A'), saved)
  assert.deepEqual(restored.show('B'), b)
  assert.deepEqual(restored.show('C'), c)
  assert.equal(restored.show('legacy'), undefined)
  writeFileSync(join(root, a.worktreeId, 'A', 'discussion.json'), JSON.stringify(b))
  assert.throws(() => restored.update('A', '/left', 0, goal), /Mismatched/)
  assert.deepEqual(restored.show('B'), b)
})

test('a failed first write does not reserve the Task, while corrupt and duplicate files remain protected', t => {
  const { store, root } = fixture(t)
  const edit = { node: node('goal', null) }
  const a = store.update('A', '/left', 0, edit)
  const dir = join(root, a.worktreeId, 'B')
  mkdirSync(dir)
  writeFileSync(join(dir, 'discussion.json.interrupted.tmp'), 'unfinished')
  const restored = new DiscussionStore(root)
  assert.equal(restored.has('B'), false)
  const b = restored.update('B', '/right', 0, edit)
  assert.deepEqual(new DiscussionStore(root).show('B'), b)
  writeFileSync(join(dir, 'discussion.json'), '{}')
  assert.throws(() => new DiscussionStore(root).update('B', '/left', 0, edit), /Multiple/)
  writeFileSync(join(root, a.worktreeId, 'A', 'discussion.json'), '{')
  assert.throws(() => new DiscussionStore(root).update('A', '/left', 0, edit), SyntaxError)
})

test('rejected edits do not overwrite history or move the conversation', t => {
  const { store } = fixture(t)
  const update = (rev, edit) => store.update('A', '/repo', rev, edit)
  const saved = update(0, { node: node('goal', null) })
  assert.throws(() => update(0, { node: node('other', 'goal') }), /changed/)
  for (const edit of [
    { node: node('../escape', 'goal') }, { node: node('goal', 'other') }, { node: node('other', null) },
    { node: node('other', 'absent') }, { node: node('other', 'goal', 'a\nb') },
    { node: node('goal', null, '수정 이유 누락') }, { currentId: 'absent' },
  ]) assert.throws(() => update(1, edit))
  assert.deepEqual(store.show('A'), saved)
})

test('an unlinked worker request stays on its own workspace without changing the main agent', () => {
  const root = { id: 'goal', title: '채팅' }
  const worker = { id: 'child', title: '권한 검토', worker: { role: '검토' }, status: 'in_progress' }
  const note = { taskId: 'child', kind: 'question', workspaceId: 'one', summary: '권한 범위 확인' }
  const family = { rootId: 'goal', nodes: [root, worker], open: [note] }
  const sessions = ['one', 'two'].map(id => ({ id, name: 'Main', processStatus: 'running', agent: 'codex', taskId: 'goal' }))
  const tabs = sessions.map(s => ({ id: s.id, name: s.id, pages: [{ kind: 'terminal', id: s.id, sessionId: s.id }] }))
  const view = () => render(SessionsSidebar, { sessions, tabs, families: new Map([['goal', family]]), connection: 'connected' })
  assert.match(view(), /답변 대기 · 권한 검토 · 권한 범위 확인/)
  assert.equal(view().match(/agent-waiting/g).length, 2) // workspace and its collapsed group
  sessions.push({ id: 'gone', taskId: worker.id, processStatus: 'exited' })
  tabs[0].pages.push({ kind: 'terminal', id: 'exit-pane', sessionId: 'gone' })
  sessions.push({ id: 'elsewhere', taskId: worker.id, processStatus: 'running' })
  tabs[1].pages.push({ kind: 'terminal', id: 'another-pane', sessionId: 'elsewhere' })
  assert.match(view(), /답변 대기 · 권한 검토 · 권한 범위 확인/)
  assert.equal(view().match(/agent-waiting/g).length, 2) // workspace and its collapsed group
  family.open = []
  assert.doesNotMatch(view(), /agent-waiting/)
  assert.match(view(), /작업 중 · 권한 검토/)
})

test('a verified handoff displays the result and retires stale next steps without changing stored status', () => {
  const root = { id: 'root', title: 'Goal', status: 'pending', outcome: { taskId: 'root', kind: 'outcome',
    at: 1, seq: 1, summary: '요청 분리', usage: '두 창에서 확인', remaining: '배포' } }
  const child = { id: 'worker', parentTaskId: root.id, title: '검토', status: 'completed',
    next: '이미 마친 일', lastUpdate: { summary: '권한 분리 확인' } }
  const work = { rootId: root.id, nodes: [root, child], open: [], events: [], cursor: 1, checks: [] }
  const plan = { id: 'plan', taskId: root.id, status: 'confirmed', workers: [{ taskId: child.id, role: '작업자' }],
    phases: [], prs: [], tests: [] }
  const progress = treeProgress(work, [], plan)
  assert.equal(progress.nodes[0].status, 'completed')
  assert.equal(root.status, 'pending')
  const html = render(ContextPanel, { node: root, work: progress, original: work, sessions: [], plan })
  assert.match(html, /구현 완료.*요청 분리.*두 창에서 확인.*남은 일.*배포.*권한 분리 확인/s)
  assert.doesNotMatch(html, /이미 마친 일/)
  const other = { workspaceId: 'other', taskId: child.id, summary: '타 작업 공간의 보고', reason: '다른 대화' }
  child.lastUpdate = { ...other, kind: 'progress' }
  work.open.push({ ...other, kind: 'approval', summary: '타 작업 공간의 요청' })
  const scoped = render(ContextPanel, { node: root, work, original: work, sessions: [], plan, workspaceId: 'here' })
  assert.doesNotMatch(scoped, /타 작업 공간|다른 대화/)
})

test('only the current branch and three ancestors appear in Context, browsing and folding are local', t => {
  const { store } = fixture(t)
  let tree
  const ids = ['goal', 'history', 'environment', 'sharing', 'risk', 'decision']
  ids.forEach((id, i) => { tree = store.update('A', '/repo', i, { node: node(id, ids[i-1] ?? null) }) })
  assert.deepEqual(discussionPath(tree).map(n => n.id), ids)
  const html = render(DiscussionPath, { tree })
  assert.equal(html.match(/<nav.*?<\/nav>/s)[0].match(/aria-pressed=/g).length, 4)
  assert.equal(html.match(/aria-pressed="true"/g).length, 1)
  assert.match(html, /최종 목표.*goal.*environment.*sharing.*risk.*decision.*현재/s)
  const content = html.replace(/<[^>]+>/g, '')
  assert.match(content, /현재 논의 중.*제약- 요청을 보낸 서버로만 응답/s)
  assert.doesNotMatch(content, /history|- - 이력|원문/)
  const map = render(DiscussionMap, { tree, initial: 'history' })
  assert.match(map, /90%/)
  assert.match(map, /aria-pressed="true".*?history.*현재.*decision/s)
  assert.equal(branchLayout(tree.nodes, new Set(['environment'])).positions.size, 3)
  assert.equal(store.show('A').currentId, 'decision')
  const draft = quoteBranch({ ...tree.nodes[0], title: '승인\n경로\r\x1b' })
  assert.equal(draft, '승인 경로')
  assert.equal(quoteBranch({ ...tree.nodes[0], question: '누가 승인할까?' }), '누가 승인할까?')
  assert.doesNotMatch(draft, /[\r\n\x1b]/)
  const task = { id: 'A', title: 'Approval', status: 'pending', waitingFor: [], planTaskId: 'A' }
  const work = { rootId: 'A', nodes: [task], discussion: tree, events: [], open: [], checks: [], cursor: 0 }
  const props = { work, sessions: [], node: task, connected: true, treePlan: { plan: null } }
  const before = render(DetailSidebar, { ...props, showPanel() {} })
  assert.match(before, /Context.*패널로 보기.*최종 목표/s)
  assert.equal(before.match(/>Context</g).length, 1)
  assert.doesNotMatch(before, />task</)
  assert.doesNotMatch(before, />(Plan|Tests|Git)</)
  const plan = { taskId: 'A', id: 'plan', goal: 'Approval', revision: 2, status: 'confirmed', phases: [], workers: [], tests: [], prs: [] }
  const after = render(DetailSidebar, { ...props, treePlan: { plan } })
  assert.match(after, /계획 확정.*구현 요청 대기.*Context.*Plan.*Tests.*Git/s)
})

test('Context retains the premise and decision in the selected branch and uses the short caption on the map', t => {
  const { store } = fixture(t)
  store.update('A', '/repo', 0, { node: node('goal', null, '채팅에서 Codex 질문과 승인 처리') })
  const selected = { ...node('unit', 'goal', '워크스페이스 하나가 작업 하나일까?'),
    role: 'question', kind: '설계 기준', caption: '워크스페이스와 작업',
    question: '여러 계획의 작업자 승인을 어떻게 구분할까?',
    mapSummary: '한 화면에서 여러 계획을 실행 가능',
    summary: ['같은 워크스페이스에서도 독립적인 계획을 실행 가능', '화면에서 탭을 묶는 기준과 작업자를 지휘하는 기준 구분'],
    details: [{ title: '상황', items: ['같은 워크스페이스에서 세션을 여러 개 시작', '각 세션에 다른 작업 배정'] },
      { title: '판단할 점', items: ['작업자의 승인을 어느 메인이 받을지 결정 필요'] }] }
  const tree = store.update('A', '/repo', 1, { node: selected })
  const panel = render(DiscussionPath, {tree})
  assert.match(panel, /계획 작성 중.*채팅에서 Codex 질문과 승인 처리.*논의 흐름.*전체 보기/s)
  assert.match(panel, /aria-current="step" aria-pressed="true".*워크스페이스 하나가 작업 하나일까\?.*독립적인 계획.*기준 구분/s)
  assert.match(panel.replace(/<[^>]+>/g, ''), /현재 논의 중.*승인을 어떻게 구분할까\?상황- 같은 워크스페이스.*- 각 세션에 다른 작업 배정판단할 점- 작업자의 승인/s)
  const map = render(DiscussionMap, { tree, initial: 'goal' })
  assert.match(map, />설계 기준<.*현재.*워크스페이스와 작업.*한 화면에서 여러 계획을 실행 가능/s)
  assert.doesNotMatch(map, /작업자의 승인을 어느 메인이/)
})

test('a deep discussion within the storage limit can be laid out, fitted and folded', () => {
  const { fitScale } = require('../src/renderer/Discussion')
  const nodes = Array.from({ length: 6000 }, (_, i) => ({
    id: String(i), parentId: i ? String(i - 1) : null, kind: '논의', title: '제약', summary: ['배경'], details: [],
  }))
  assert.ok(JSON.stringify(nodes).length < 1024 * 1024)
  const layout = branchLayout(nodes, new Set())
  assert.equal(layout.positions.size, nodes.length)
  const fit = fitScale({ width: 1000, height: 800 }, layout)
  assert.ok(fit > 0 && fit * layout.width <= 1000)
  assert.equal(branchLayout(nodes, new Set(['2'])).positions.size, 3)
})

test('folding a subtree keeps sibling order and recenters parents around visible rows', () => {
  const nodes = [node('goal', null), node('left', 'goal'), node('right', 'goal'),
    node('a', 'left'), node('b', 'left'), node('c', 'left')]
  const before = branchLayout(nodes, new Set()).positions
  assert.ok(before.get('a').y < before.get('b').y && before.get('b').y < before.get('c').y)
  assert.ok(before.get('c').y < before.get('right').y)
  const after = branchLayout(nodes, new Set(['left'])).positions
  assert.equal(after.get('left').children, true)
  assert.equal(after.get('goal').y, (after.get('left').y + after.get('right').y) / 2)
  assert.ok(after.get('goal').y < before.get('goal').y)
})

test('a legacy agreement retains its parent on disk but links directly to the goal in the UI', t => {
  const { store, root } = fixture(t)
  const rows = [
    ['goal', null, '노트 탐색과 편집 개선'],
    ['folder', 'goal', '하위 폴더에서 노트 찾기'],
    ['empty', 'goal', '질문으로 바꿔도 빈 목록이 남음'],
    ['effect', 'empty', '질문이 앞 문단에 붙으면 무엇이 달라질까?'],
    ['rule', 'effect', '부모 지정은 앱에서 담당'],
    ['keep', 'rule', '기존 부모 블록 규칙 유지'],
  ]
  rows.forEach(([id, parent, title], index) =>
    store.update('notes', '/repo', index, { node: node(id, parent, title) }))
  const agreement = { ...node('confirmed', 'keep', '노트 편집 범위 확정'), role: 'agreement',
    caption: '작업 범위', mapSummary: '목록과 문단에 같은 규칙 적용', relatedIds: ['folder'] }
  const tree = store.update('notes', '/repo', rows.length, { node: agreement })
  const restored = new DiscussionStore(root).show('notes')
  assert.deepEqual(restored, tree)
  const panel = render(DiscussionPath, { tree: restored })
  assert.match(panel, /작업 의도 확정 · 계획 등록 전.*노트 탐색과 편집 개선.*작업 배경.*확정한 작업 범위.*노트 편집 범위 확정.*결정 근거.*하위 폴더/s)
  assert.doesNotMatch(panel, /질문이 앞 문단|부모 지정|기존 부모/)
  assert.equal(restored.nodes.at(-1).parentId, 'keep')
  assert.match(panel, /논의 흐름.*<nav.*작업 배경.*aria-current="step".*작업 범위.*<\/nav>.*확정한 작업 범위/s)
  assert.deepEqual(discussionPath(restored).map(n => n.id), ['goal', 'confirmed'])
  assert.deepEqual(discussionPath(restored, 'keep').map(n => n.id), ['goal', 'empty', 'effect', 'rule', 'keep'])
  assert.equal(panel.match(/>노트 탐색과 편집 개선</g).length, 1)
  assert.match(render(DiscussionMap, { tree, initial: 'confirmed' }), /작업 범위.*목록과 문단에 같은 규칙 적용/s)
  for (const relatedIds of [['other-task'], ['confirmed'], ['folder', 'folder'], 'goal']) {
    assert.throws(() => store.update('notes', '/repo', tree.revision,
      { node: { ...agreement, relatedIds }, reason: 'Invalid links' }), /related branch/)
  }
  assert.deepEqual(store.show('notes'), tree)
})

test('legacy confirmation beside its topics exposes them without inventing a parent or editing history', t => {
  const { store } = fixture(t)
  store.update('A', '/repo', 0, { node: node('goal', null, '작업 목표') })
  const prior = node('issue', 'goal', '기존 동작의 영향')
  store.update('A', '/repo', 1, { node: prior })
  store.update('A', '/repo', 2, { node: { ...prior, title: '부모 규칙 확인' }, reason: '앱과 서버 구분' })
  const tree = store.update('A', '/repo', 3, { node: { ...node('done', 'goal', '범위 확정'), kind: '확정' } })
  assert.match(render(DiscussionPath, { tree }), /함께 논의한 내용.*부모 규칙 확인/s)
  const { DiscussionBrowse } = require('../src/renderer/Discussion')
  const html = renderToStaticMarkup(createElement(DiscussionBrowse.Provider, { value: { selected: 'issue' } },
    createElement(DiscussionPath, { tree })))
  assert.match(html, /현재 위치로.*앞서 검토한 내용.*기존 동작의 영향/s)
  assert.deepEqual(store.show('A'), tree)
})

test('topic summaries lead to their own context and the overview keeps current and selected nodes distinct', () => {
  const { DiscussionBrowse, outlineBranches } = require('../src/renderer/Discussion')
  const { discussionBranches } = require('../dist/runtime/shared/discussion')
  const nodes = [node('goal', null, '노트 개선'), node('path', 'goal', '경로가 없는 문제'),
    node('check', 'path', '문서 경로 확인'),
    { ...node('folders', 'check', '폴더 생성과 이동'), role: 'decision', caption: '노트 탐색', summary: ['경로에서 하위 폴더 열기'] },
    node('core', 'goal', '소속 규칙 확인'),
    { ...node('owner', 'core', '질문 소속 유지'), role: 'decision', summary: ['기존 부모 규칙 적용'] },
    { ...node('agreed', 'owner', '여러 기능 확정'), role: 'agreement', relatedIds: ['folders', 'owner'],
      details: [{ title: '유지와 제외', items: ['기존 데이터 유지'] }] }]
  const tree = { currentId: 'agreed', nodes, history: [] }
  const agreement = render(DiscussionPath, { tree })
  assert.match(agreement, /작업 배경.*확정한 작업 범위.*노트 탐색.*경로에서 하위 폴더 열기.*질문 소속 유지.*기존 부모 규칙 적용.*유지와 제외/s)
  assert.doesNotMatch(agreement, /결정 근거|소속 규칙 확인/)
  const branch = renderToStaticMarkup(createElement(DiscussionBrowse.Provider, { value: { selected: 'folders' } },
    createElement(DiscussionPath, { tree })))
  assert.match(branch, /현재 위치로.*경로가 없는 문제.*문서 경로 확인.*aria-pressed="true".*폴더 생성과 이동/s)
  assert.doesNotMatch(branch, /소속 규칙 확인|aria-current="step"/)
  assert.equal(branch.match(/폴더 생성과 이동/g).length, 1)
  const all = discussionBranches(tree)
  assert.equal(all.at(-1).parentId, 'goal')
  assert.equal(tree.nodes.at(-1).parentId, 'owner')
  assert.deepEqual(outlineBranches(all, tree.currentId, 'core').map(n => [n.id,n.parentId]),
    [['goal',null],['folders','goal'],['core','goal'],['owner','core'],['agreed','goal']])
  assert.equal(tree.currentId, 'agreed')
})

test('map follows the agreed topic order even for topics added after confirmation', () => {
  const { outlineBranches } = require('../src/renderer/Discussion')
  const nodes = [node('goal', null), { ...node('first', 'goal'), role: 'decision' },
    { ...node('agreed', 'goal'), role: 'agreement', relatedIds: ['last', 'first'] },
    { ...node('last', 'goal'), role: 'decision', details: [], relatedIds: ['first'] }]
  const outline = outlineBranches(nodes, 'agreed', 'agreed')
  const { positions } = branchLayout(outline, new Set(), 82)
  assert.ok(positions.get('last').y < positions.get('first').y)
  assert.ok(positions.get('first').y < positions.get('agreed').y)
  assert.deepEqual(nodes.map(n => n.id), ['goal', 'first', 'agreed', 'last'])
  const tree = { nodes, currentId: 'last', history: [] }
  const panel = render(DiscussionPath, { tree })
  assert.match(panel, /결정 근거.*first/s)
  assert.doesNotMatch(panel, /결정한 내용/)
})

test('ordered work requests survive reload and edits without moving or enlarging the discussion', t => {
  const { store, root } = fixture(t)
  const { discussionBranches, relatedBranches, requestedWork } = require('../dist/runtime/shared/discussion')
  store.update('notes', '/one', 0, { node: node('goal', null, '문서 탐색과 편집') })
  store.update('notes', '/one', 1, { node: node('path', 'goal', '경로 탐색이 필요한 이유') })
  const before = store.update('notes', '/one', 2, { node: node('folder', 'path', '폴더 만들기까지 포함') })
  const request = { ...node('req-nav', 'goal', '상단 경로로 노트 탐색'), kind: 'work-request',
    summary: ['하위 폴더 또는 노트 열기'], relatedIds: ['folder'], details: [] }
  store.update('notes', '/two', 3, { node: request })
  store.update('notes', '/two', 4, { node: { ...request, id: 'req-edit', title: '문단 선택', relatedIds: [] }, currentId: 'folder' })
  store.update('notes', '/two', 5, { node: { ...request, title: '상단 경로에서 노트 열기' }, reason: '표현 정리' })
  const tree = new DiscussionStore(root).show('notes')
  assert.equal(tree.currentId, before.currentId)
  assert.equal(tree.worktreeId, before.worktreeId)
  assert.deepEqual(discussionBranches(tree), before.nodes)
  assert.deepEqual(discussionPath(tree), discussionPath(before))
  assert.deepEqual(relatedBranches(tree, tree.nodes[0]), [before.nodes[1]])
  assert.equal(tree.history[0].previous.title, request.title)
  const rows = requestedWork(tree, tree.nodes[1])
  assert.deepEqual(rows.map(r => [r.request.id, r.active]), [['req-nav', true], ['req-edit', false]])
  assert.deepEqual(rows[0].links, [before.nodes[2]])
  assert.deepEqual(rows[1].links, [])
  const panel = render(DiscussionPath, { tree })
  assert.match(panel, /요청한 작업.*aria-pressed="true".*상단 경로에서 노트 열기.*문단 선택.*논의 흐름.*경로 탐색이 필요한 이유/s)
  assert.doesNotMatch(render(DiscussionPath, { tree: before }), /요청한 작업/)
  const map = render(DiscussionMap, { tree, initial: 'folder' })
  assert.doesNotMatch(map, /상단 경로에서 노트 열기|문단 선택|work-request/)
  for (const edit of [
    { currentId: 'req-nav' },
    { node: node('sub', 'req-nav') },
    { node: { ...request, id: 'wrong', parentId: 'path' } },
    { node: { ...request, id: 'wrong', relatedIds: ['req-nav'] } },
    { node: { ...request, id: 'wrong', relatedIds: ['missing'] } },
    { node: { ...request, id: 'wrong', relatedIds: ['goal'] } },
    { node: { ...request, id: 'wrong', role: 'decision' } },
    { node: { ...node('topic', 'goal'), relatedIds: ['req-edit'] } },
    { node: node('req-nav', 'goal'), reason: '잘못된 전환' },
  ]) assert.throws(() => store.update('notes', '/one', 6, edit), /request|branch/i)
  assert.deepEqual(store.show('notes'), tree)
})

test('the agreement keeps the clickable path between the requests and the scope on open and return', () => {
  const { DiscussionBrowse } = require('../src/renderer/Discussion')
  const nodes = [
    { ...node('goal', null, '노트 탐색과 편집'), summary: ['현재 경로를 알기 어려움'] },
    node('check', 'goal', '부모 규칙 확인'),
    { ...node('owner', 'check', '기존 규칙 적용'), role: 'decision' },
    { ...node('agreed', 'owner', '노트 작업 확정'), role: 'agreement', caption: '전체 작업 의도 확정',
      summary: ['현재 경로에서 탐색'], relatedIds: ['folders', 'owner'] },
    { ...node('folders', 'goal', '폴더 탐색'), role: 'decision' },
    { ...node('request', 'goal', '상단 경로에서 노트 열기'), kind: 'work-request', relatedIds: ['folders'] },
  ]
  const tree = { currentId: 'agreed', nodes, history: [] }
  const browse = selected => renderToStaticMarkup(createElement(DiscussionBrowse.Provider, { value: { selected } },
    createElement(DiscussionPath, { tree })))
  const panel = render(DiscussionPath, { tree })
  assert.match(panel, /노트 탐색과 편집.*요청한 작업.*상단 경로에서 노트 열기.*논의 흐름.*전체 보기.*<nav.*<\/nav>.*확정한 작업 범위.*폴더 탐색.*기존 규칙 적용/s)
  const path = panel.match(/<nav.*?<\/nav>/s)[0]
  assert.equal(path.match(/<button /g).length, 2)
  assert.match(path, /aria-pressed="false".*작업 배경.*현재 경로를 알기 어려움.*aria-current="step" aria-pressed="true".*전체 작업 의도 확정.*<b>현재<\/b>.*현재 경로에서 탐색/s)
  assert.doesNotMatch(path, /부모 규칙 확인|기존 규칙 적용|상단 경로에서 노트 열기/)
  assert.equal(panel.match(/현재 경로에서 탐색/g).length, 1)
  assert.equal(panel.match(/aria-pressed="true"/g).length, 1)
  const background = browse('goal')
  assert.match(background, /현재 위치로.*<nav.*aria-pressed="true".*작업 배경.*aria-current="step" aria-pressed="false".*전체 작업 의도 확정.*현재 경로에서 탐색.*<\/nav>/s)
  assert.equal(background.match(/aria-pressed="true"/g).length, 1)
  assert.equal(background.match(/현재 경로를 알기 어려움/g).length, 1)
  assert.match(browse('folders'), /현재 위치로.*논의 흐름.*<nav.*폴더 탐색.*<\/nav>/s)
  assert.equal(browse('agreed'), panel)
  assert.equal(nodes[3].parentId, 'owner')
})

test('a draft phase has context before assignment and keeps its reasons through a revisit and assignment', () => {
  const { phasePlan, groupPlan } = require('../src/renderer/plan-tree')
  const { phaseDiscussion, phaseNeighbors } = require('../src/renderer/phase-context')
  const root = { id: 'main', title: '주문', status: 'pending', planRevision: 1, waitingFor: [] }
  const nodes = [node('goal', null, '주문 관리'), node('cause', 'goal', '일부 선택해도 모두 저장됨'),
    { ...node('rule', 'cause', '선택한 주문만 CSV로 저장'), role: 'decision' },
    { ...node('other', 'goal', '리뷰 알림 발송'), role: 'decision' },
    { ...node('agreed', 'goal', '전체 범위'), role: 'agreement', relatedIds: ['rule', 'other'] },
    { ...node('req', 'goal', '주문 내보내기'), kind: 'work-request', relatedIds: ['rule'] },
    { ...node('second', 'goal', '담당자 알림'), kind: 'work-request', relatedIds: ['other'] }]
  const tree = { taskId: 'main', nodes, currentId: 'agreed', history: [] }
  const a = { id: 'a', title: '선택한 주문만 CSV로 저장', summary: '선택 ID를 보존한다.', discussionIds: ['req'], status: 'pending' }
  const b = { id: 'b', title: '다운로드', dependsOn: ['a'], discussionIds: ['rule'], status: 'pending' }
  const c = { id: 'c', title: '알림 처리', discussionIds: ['second'], status: 'pending' }
  const plan = { id: 'p', taskId: root.id, status: 'draft', revision: 1, history: [{ at: 1 }],
    phases: [a, b, c], workers: [], groups: [], tests: [], prs: [] }
  const work = { rootId: root.id, nodes: [root], discussion: tree, checks: [], events: [], open: [], cursor: 0 }
  const view = (slice, scopeTitle, selected = root) => render(ContextPanel, { work, original: work, fullPlan: plan,
    plan: slice, node: selected, sessions: [], scopeTitle, workspaceId: 'here', expandDiscussion() {} })
  const main = view(plan)
  assert.match(main, /계획 초안.*주문 내보내기.*담당자 알림/s)
  assert.doesNotMatch(main, /계획 등록 전/)
  const phase = () => view(phasePlan(plan, { id: 'phase/a', tests: [], prs: [] }), a.title)
  assert.match(phase(), /선택 ID를 보존한다.*이 결과가 필요한 작업.*다운로드.*관련 요청.*주문 내보내기.*논의 흐름.*전체 보기.*일부 선택해도 모두 저장됨.*선택한 주문만 CSV로 저장/s)
  assert.doesNotMatch(phase(), /아직 기록된|담당자 알림|리뷰 알림|후보|Activity type/)
  assert.match(view(groupPlan(plan, { phaseIds: ['a', 'c'], title: '묶음' }), '묶음'), /주문 내보내기.*담당자 알림/s)
  assert.deepEqual(phaseNeighbors(plan, [b]).before, [a])
  assert.deepEqual(phaseDiscussion(tree, plan, [b]).requests.map(n => n.id), ['req'])
  assert.equal(phaseDiscussion(tree, { ...plan, taskId: 'wrong' }, [b]), undefined)
  const old = { ...a, discussionIds: undefined }
  assert.equal(phaseDiscussion(tree, plan, [old]).suggested, true)
  assert.deepEqual(phaseDiscussion(tree, plan, [{ ...old, discussionIds: [] }]).requests, [])
  nodes.push({ ...node('new', 'rule', '선택이 없으면 파일을 생략할까?'), role: 'question' })
  tree.currentId = 'new'
  assert.match(phase(), /aria-current="step".*선택이 없으면 파일을 생략할까/s)
  assert.doesNotMatch(view({ ...plan, phases: [c] }, c.title), /파일을 생략/)
  assert.deepEqual(a.discussionIds, ['req'])

  const first = { taskId: 'one', role: '저장', dependsOn: [], commitIds: [] }
  const second = { taskId: 'two', role: '전달', dependsOn: ['one'], commitIds: [] }
  plan.workers = [first, second]
  plan.status = 'confirmed'
  a.taskId = first.taskId
  b.taskId = second.taskId
  delete b.dependsOn
  assert.deepEqual(phaseNeighbors(plan, [a]).after, [b])
  const worker = { id: first.taskId, title: a.title, worker: first, status: 'in_progress', waitingFor: [],
    lastUpdate: { taskId: first.taskId, at: 30, seq: 3, workspaceId: 'here', kind: 'progress', summary: '누락된 ID 재현' } }
  work.nodes.push(worker)
  work.events.push({ taskId: 'two', kind: 'change', summary: '다른 담당자의 변경' },
    { taskId: 'one', workspaceId: 'elsewhere', kind: 'progress', summary: '다른 작업 공간의 진행' })
  const assigned = view({ ...plan, phases: [a] }, undefined, worker)
  assert.match(assigned, /주문 내보내기.*누락된 ID 재현/s)
  assert.doesNotMatch(assigned, /다른 담당자|다른 작업 공간|아직 기록된 대화/)
})

test('phase context keeps the evidence path when selecting an earlier check from a related request', () => {
  const { DiscussionBrowse, PhaseContext } = require('../src/renderer/Discussion')
  const nodes = [node('goal', null), node('issue', 'goal', '빈 줄에서 커서 이동'),
    node('check', 'issue', '블록 경계 처리 순서 확인'),
    { ...node('rule', 'check', '서식만 해제'), role: 'decision' },
    { ...node('topic', 'goal', '목록 편집 규칙'), role: 'decision', relatedIds: ['rule'] },
    { ...node('agreed', 'goal'), role: 'agreement', relatedIds: ['topic'] },
    { ...node('request', 'goal', '빈 줄 유지'), kind: 'work-request', relatedIds: ['rule'] },
    node('other', 'goal', '관련 없는 검토')]
  const tree = { taskId: 'main', nodes, currentId: 'agreed', history: [] }
  const phases = [{ id: 'a', title: '목록', discussionIds: ['topic'] }]
  const plan = { taskId: 'main', phases, workers: [] }
  const browse = selected => renderToStaticMarkup(createElement(DiscussionBrowse.Provider, { value: { selected } },
    createElement(PhaseContext, { tree, plan, phases, title: '목록' })))
  assert.match(browse('check'), /빈 줄 유지.*<nav.*빈 줄에서 커서 이동.*aria-pressed="true".*블록 경계 처리 순서 확인.*서식만 해제.*<\/nav>/s)
  assert.match(browse('other'), /<nav.*목록 편집 규칙.*<\/nav>/s)
  assert.doesNotMatch(browse('other'), /관련 없는 검토/)
  assert.equal(tree.currentId, 'agreed')
})

test('the selected path highlights shared requests without treating the agreement as a specific request', () => {
  const { requestedWork } = require('../dist/runtime/shared/discussion')
  const req = (id, ...relatedIds) => ({ ...node(id, 'goal'), kind: 'work-request', relatedIds })
  const nodes = [node('goal', null), node('question', 'goal'), node('check', 'question'),
    node('decision', 'check'), node('revisit', 'decision'), node('other', 'goal'),
    { ...node('topic', 'goal'), role: 'decision', relatedIds: ['decision', 'other'] },
    { ...node('agreed', 'decision'), role: 'agreement', relatedIds: ['topic'] },
    req('req-a', 'decision'), req('req-b', 'decision', 'other'), req('req-c', 'other')]
  const tree = { nodes, currentId: 'agreed', history: [] }
  const active = id => requestedWork(tree, nodes.find(n => n.id === id)).filter(r => r.active).map(r => r.request.id)
  for (const id of ['question', 'check', 'decision', 'revisit']) assert.deepEqual(active(id), ['req-a', 'req-b'])
  assert.deepEqual(active('other'), ['req-b', 'req-c'])
  assert.deepEqual(active('topic'), ['req-a', 'req-b', 'req-c'])
  assert.deepEqual(active('agreed'), [])
  assert.deepEqual(active('goal'), [])
  assert.equal(tree.currentId, 'agreed')
})
