const test = require('node:test')
const assert = require('node:assert/strict')
require('./helpers/register-renderer.cjs')
const { createElement } = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const { RequestOverview, RequestDetails } = require('../src/renderer/Requests')
const model = require('../src/renderer/issues')
const render = (component, props) => renderToStaticMarkup(createElement(component, props))
function fixture() {
  const items = Array.from({ length: 12 }, (_, i) => ({
    id: 'i' + i,
    title: '이슈 ' + i,
    groupId: 'g',
    turns: Array.from({ length: i === 0 ? 3 : i < 3 ? 2 : 1 }, (_, j) => ({
      subject: '지시 ' + i + '-' + j,
      id: i + '-' + j,
      at: 100 * i + j,
      provider: 'codex',
      kind: 'change',
      summary: '결과 ' + i + '-' + j,
      status: i === 10 ? 'review' : i === 9 ? 'interrupted' : 'completed',
    })),
  }))
  return { revision: 1, tabId: 'tab', enabled: true, groups: [{ id: 'g', title: '편집기' }], items }
}
test('t-counts: one equal row per issue, plan separate, filter by latest status and search all turns', () => {
  const board = fixture()
  const view = { board, ...model.issueList(board, 'all', '', []), filter: 'all', search: '', collapsed: [] }
  const html = render(RequestOverview, {
    view,
    plans: [{ nodes: [{ title: '계획', status: 'completed' }], open: [], checks: [], rootId: 'p' }],
  })
  assert.equal((html.match(/class="request-card"/g) || []).length, 12)
  assert.doesNotMatch(html, /requests-done/)
  assert.match(html, /전체 <b>12/)
  assert.match(html, /완료 <b>10/)
  assert.deepEqual(
    view.visible.slice(0, 3).map(x => x.id),
    ['i10', 'i9', 'i11']
  )
  for (const state of ['review', 'interrupted']) assert.equal(model.issueList(board, state, '', []).visible.length, 1)
  assert.equal(model.issueList(board, 'all', '결과 0-0', ['g']).visible.length, 1)
  assert.equal(model.issueList(board, 'all', '', ['g']).visible.length, 0)
  assert.ok(model.issueList(board, 'completed', '', []).selected)
})

test('t-turn-order: latest first, stable selection, immutable history and no split on the oldest turn', () => {
  const board = fixture()
  const view = { board, ...model.issueList(board, 'all', '', [], 'i0') }
  const html = render(RequestDetails, { view, sessions: [] })
  assert.match(html, /지시 0-2.*결과 0-2.*지시 0-1.*지시 0-0/s)
  assert.equal(html.split('지시 0-2').length, 2)
  assert.equal(html.split('여기부터 분리').length, 3)
  assert.doesNotMatch(html.slice(html.indexOf('지시 0-0')), /여기부터 분리/)
  assert.equal(board.items[0].turns[0].id, '0-0')
  assert.equal(model.issueList(board, 'review', '', [], 'i0').selected.id, 'i10')
})

test('t-reorganize: resolve only direct links by turn, even when two repositories share a SHA', () => {
  const board = fixture()
  const commit = { repoId: 'r', sha: '1'.repeat(40), title: '수정', repository: 'app', time: 1 }
  board.commitLinks = [
    { ...commit, requestId: '0-0' },
    { ...commit, repoId: 'other', requestId: '0-0' },
    { ...commit, sha: '2'.repeat(40), requestId: '0-1' },
    { ...commit, sha: '3'.repeat(40), taskId: 'task' },
  ]
  const view = {
    board,
    ...model.issueList(board, 'completed', '', [], 'i0'),
    filter: 'completed',
    links: model.commitIndex(board),
  }
  assert.equal(view.links.count('i0'), 3)
  assert.deepEqual(
    [...view.links.byTurn.values()].map(x => x.length),
    [2, 1]
  )
  assert.match(render(RequestDetails, { view, sessions: [] }), /등록된 커밋 없음.*2222222.*1111111/s)
  const turns = board.items[0].turns.splice(1)
  board.items.unshift({ id: 'split', title: '분리', turns })
  const index = model.commitIndex(board)
  assert.equal(index.count('split'), 1)
  assert.equal(index.count('i0'), 2)
})

test('t-unlinked: clean worktrees default to commits, direct and task links stay distinct from pending counts', () => {
  const { repositories, totals, categoryFor, commitRows } = require('../src/renderer/repositories')
  const commits = ['a', 'b', 'c'].map(sha => ({
    sha,
    title: sha,
    time: 1,
    targets: [{ worktreeId: 'w', kind: 'pending' }],
  }))
  const repo = { repoId: 'r', repository: 'app', trees: [{ files: [], comparison: { kind: 'pending' } }], commits }
  const board = fixture()
  board.commitLinks = [
    { repoId: 'r', sha: 'a', requestId: '0-0' },
    { repoId: 'r', sha: 'b', taskId: 'task' },
    { repoId: 'missing', repository: 'deleted', sha: 'c', taskId: 'task' },
  ]
  const links = model.commitIndex(board)
  assert.equal(categoryFor(repo), 'commits')
  assert.equal(categoryFor(repo, 'files'), 'files')
  assert.equal(totals(repo).pending, 3)
  assert.deepEqual(
    commitRows(repo, links, 'commits', true).map(c => c.sha),
    ['c']
  )
  assert.equal(commitRows(repo, links, 'history', true).length, 2)
  assert.equal(totals(repo).pending, 3)
  const list = repositories({ repositories: [repo] }, links)
  assert.equal(list.length, 2)
  assert.ok(totals(list[1]).unknown)
})

test('t-race and t-roundtrip: isolate reversed requests, follow a moved turn and do not replace a deleted one', () => {
  const { QueryOrder, initialPage, issueDestination } = require('../src/renderer/board-navigation')
  const order = new QueryOrder()
  const first = order.begin('one')
  const early = order.begin('two')
  const latest = order.begin('two')
  assert.ok(latest('two'))
  assert.ok(!early('two') && !first('one') && !latest('one'))
  const board = fixture()
  const from = { ...initialPage, search: '숨김', filter: 'interrupted', collapsed: ['g'], repositoryMode: true }
  const destination = issueDestination(from, '0-1', model.commitIndex(board))
  assert.equal(destination.selection, 'i0')
  assert.equal(destination.filter, 'all')
  assert.equal(destination.search, '')
  assert.deepEqual(destination.collapsed, [])
  assert.equal(from.search, '숨김')
  const turns = board.items[0].turns.splice(1)
  board.items.push({ id: 'new', turns })
  assert.equal(issueDestination(from, '0-1', model.commitIndex(board)).selection, 'new')
  board.items.pop()
  assert.equal(issueDestination(from, '0-1', model.commitIndex(board)).selection, undefined)
})

test('returning to a workspace can restore the last board immediately, never a lower revision', () => {
  const one = fixture()
  const two = { ...fixture(), tabId: 'two', revision: 2 }
  const boards = model.rememberBoard(model.rememberBoard({}, one), two)
  assert.equal(boards[one.tabId], one)
  assert.equal(boards.two, two)
  assert.equal(model.rememberBoard(boards, { ...two, revision: 1 }), boards)
})

test('direct links reveal a selected commit beyond the first page, newest registration first on equal Git dates', () => {
  const { commitRows, rowLimit } = require('../src/renderer/repositories')
  const board = fixture()
  board.commitLinks = Array.from({ length: 125 }, (_, i) => ({
    repoId: 'r',
    sha: String(i),
    time: 1,
    requestId: '0-0',
  }))
  const rows = commitRows({ repoId: 'r' }, model.commitIndex(board), 'history', false)
  assert.equal(rows[0].sha, '124')
  assert.equal(rowLimit(rows, {}), 60)
  assert.equal(rowLimit(rows, { sha: '0' }), 180)
  assert.equal(rowLimit(rows, { limit: 120, sha: '124' }), 120)
})

test('an active request cannot be reassigned by reporting from a different or detached Task', async t => {
  const { RequestStore } = require('../dist/runtime/server/request-store')
  const { mkdtempSync, rmSync } = require('node:fs')
  const { tmpdir } = require('node:os')
  const { join } = require('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'munni-requests-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new RequestStore(dir, () => {})
  const link = { tabId: 'board', paneId: 'pane', sessionId: 'agent' }
  store.change({ action: 'record', tabId: 'board', revision: 0, enabled: true })
  const { ticket } = store.prepare('board', 'agent', { provider: 'codex', conversationId: 'thread' }, 'turn')
  const { revision } = store.list('agent', ticket, 'original')
  const { id } = await store.start({ link, ticket, revision, kind: 'change', title: '수정', newGroup: '주제' },
    'original', dir, 'codex')
  const report = { status: 'completed', summary: '완료' }
  for (const task of ['other', null]) {
    assert.throws(() => store.update('agent', id, report, task ?? undefined), /Task/)
    assert.throws(() => store.checkCommit('board', 'agent', id, task), /Task/)
  }
  const [turn] = store.show('board').items[0].turns
  assert.equal(turn.taskId, 'original')
  assert.equal(turn.status, 'in_progress')
  store.checkCommit('board', 'agent', id, 'original')
  store.update('agent', id, report, 'original')
  assert.equal(store.show('board').items[0].turns[0].status, 'completed')
})
