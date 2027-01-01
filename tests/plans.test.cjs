const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { PlanStore } = require('../dist/runtime/server/plan-store')
const { TaskStore } = require('../dist/runtime/server/task-store')

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'munni-plans-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'tasks.json')
  const tasks = new TaskStore(file)
  const { id } = tasks.create({ title: 'Feature', projectId: dir })
  const events = []
  const plans = new PlanStore(join(dir, 'plans'), tasks, event => events.push(event))
  const draft = plans.update(id, {
    goal: 'Session recovery', approach: 'Save the workspace',
    prs: [{
      id: 'pr', title: 'Recovery', purpose: 'Recover state', scope: 'Workspace',
      commits: ['api', 'ui'].map(id => ({
        id, message: id, purpose: 'Support recovery', changes: ['Restore ' + id], plannedFiles: [id + '.ts'],
      })),
    }],
    tests: [{
      id: 'restore', name: 'Restore selection', type: 'unit', purpose: 'Preserve focus',
      given: 'An open pane', when: 'Reconnecting', then: 'Focus restored', commitId: 'ui', prId: 'pr',
    }],
  })
  return { id, tasks, plans, draft, file, events }
}

test('phase discussion links are validated against the root and survive review, assignment and reload', t => {
  const { id, tasks, draft, file } = fixture(t)
  const { DiscussionStore } = require('../dist/runtime/server/discussion-store')
  const dir = require('node:path').dirname(file)
  const discussions = new DiscussionStore(join(dir, 'context'))
  const plans = new PlanStore(join(dir, 'plans'), tasks, () => {}, discussions)
  const put = (revision, key, kind) => discussions.update(id, dir, revision, { node: {
    id: key, title: key, kind, parentId: revision ? 'goal' : null, summary: [key], details: [],
  } })
  put(0, 'goal', '목표')
  put(1, 'rule', '결정')
  put(2, 'request', 'work-request')
  const phase = { id: 'recover', title: 'Recover selection', dependsOn: [], commitIds: ['api', 'ui'] }
  const edit = discussionIds => plans.update(id, { ...draft, phases: [{ ...phase, discussionIds }] })
  for (const invalid of [['foreign'], ['rule', 'rule'], ['goal'], 'rule']) assert.throws(() => edit(invalid), /discussion|request/)
  assert.equal(plans.show(id).revision, draft.revision)
  const links = ['rule', 'request']
  const linked = edit(links)
  const revised = plans.update(id, { ...linked, phases: [{ ...phase, title: 'Restore selection' }] })
  assert.deepEqual(revised.phases[0].discussionIds, links)
  const assigned = plans.confirm(id, revised.revision, true)
  assert.ok(assigned.phases[0].taskId)
  const restored = new PlanStore(join(dir, 'plans'), tasks, () => {}, discussions).show(id)
  assert.deepEqual(restored.phases[0].discussionIds, links)
  assert.deepEqual(discussions.show(id).nodes.map(n => n.id), ['goal', 'rule', 'request'])
})

test('confirmation requires the exact reviewed revision, including for a confirmed plan', t => {
  const { id, plans, draft, events } = fixture(t)
  assert.throws(() => plans.confirm(id), /revision/)
  const next = plans.update(id, { ...draft, goal: 'Recovery after disconnect' })
  assert.throws(() => plans.confirm(id, draft.revision), /revision/)
  assert.throws(() => plans.update(id, draft), /revision/)
  const confirmed = plans.confirm(id, next.revision)
  assert.equal(confirmed.status, 'confirmed')
  assert.throws(() => plans.confirm(id, next.revision), /revision/)
  assert.deepEqual(plans.confirm(id, confirmed.revision), confirmed)
  assert.equal(events.length, 3)
})

test('two workers can progress independently, stale writes to the same commit fail', t => {
  const { id, plans, draft } = fixture(t)
  const start = plans.confirm(id, draft.revision)
  const api = plans.setProgress(id, 'api', 'in_progress', start.revision)
  const ui = plans.setProgress(id, 'ui', 'in_progress', start.revision)
  assert.throws(() => plans.setProgress(id, 'api', 'blocked', start.revision), /revision/)
  assert.throws(() => plans.setProgress(id, 'api', 'completed'), /revision/)
  assert.throws(() => plans.setProgress(id, 'api', 'completed', 9999), /revision/)
  plans.setProgress(id, 'api', 'completed', api.revision)
  const done = plans.setProgress(id, 'ui', 'completed', ui.revision)
  assert.equal(done.status, 'confirmed')
  assert.deepEqual(done.prs[0].commits.map(c => c.status), ['completed', 'completed'])
  assert.deepEqual(plans.update(id, done), done)
})

test('a worker cannot finish a changed plan even if its commit ID is unchanged', t => {
  const { id, plans, draft } = fixture(t)
  const old = plans.setProgress(id, 'api', 'in_progress', draft.revision)
  old.prs[0].commits[0].changes.push('Save new field')
  const updated = plans.update(id, old)
  assert.throws(() => plans.setProgress(id, 'api', 'completed', old.revision), /revision/)
  assert.equal(plans.show(id).prs[0].commits[0].status, 'pending')
  assert.equal(plans.show(id).revision, updated.revision)
})

for (const [name, edit, expected] of [
  ['planned files', p => p.prs[0].commits[0].plannedFiles.push('db.ts'), ['pending', 'completed']],
  ['test expectation', p => { p.tests[0].then = 'Focus and size restored' }, ['completed', 'pending']],
  ['removed test', p => p.tests.pop(), ['completed', 'pending']],
  ['moved test', p => { p.tests[0].commitId = 'api' }, ['pending', 'pending']],
  ['new PR test', p => p.tests.push({ ...p.tests[0], id: 'all', commitId: undefined }), ['pending', 'pending']],
  ['scope', p => { p.prs[0].scope = 'All workspaces' }, ['pending', 'pending']],
  ['goal', p => { p.goal = 'New goal' }, ['pending', 'pending']],
  ['labels', p => { p.prs[0].title = 'Title'; p.prs[0].commits[0].message = 'Fix title' }, ['completed', 'completed']],
]) {
  test('only affected progress resets after changes to ' + name, t => {
    const { id, plans, draft } = fixture(t)
    plans.setProgress(id, 'api', 'completed', draft.revision)
    const done = plans.setProgress(id, 'ui', 'completed', draft.revision)
    const reviewed = plans.confirm(id, done.revision)
    edit(reviewed)
    const saved = plans.update(id, reviewed)
    assert.equal(saved.status, 'draft')
    assert.deepEqual(plans.show(id).prs[0].commits.map(c => c.status), expected)
  })
}

test('unsupported fields and attempts to inject completed work fail without persisting', t => {
  const { id, plans, draft, events } = fixture(t)
  for (const target of [draft, draft.prs[0], draft.prs[0].commits[0], draft.tests[0]]) {
    target.dependsOn = ['api']
    assert.throws(() => plans.update(id, draft), /dependsOn/)
    delete target.dependsOn
  }
  draft.prs[0].commits.push({ ...draft.prs[0].commits[0], id: 'added', status: 'completed' })
  assert.throws(() => plans.update(id, draft), /commit-status/)
  assert.equal(events.length, 1)
  assert.equal(plans.show(id).prs[0].commits.length, 2)
})

test('a Task completion keeps its time on edits and reloads until it is reopened', t => {
  const { id, tasks, file } = fixture(t)
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const done = tasks.update(id, { status: 'completed' }, tasks.get(id).revision)
  assert.equal(done.completedAt, 1000)
  now = 2000
  const restored = new TaskStore(file)
  const changed = restored.update(id, { title: 'new', status: 'completed' }, done.revision)
  assert.equal(changed.completedAt, 1000)
  assert.equal(changed.updatedAt, 2000)
  const legacy = JSON.parse(readFileSync(file, 'utf8'))
  delete legacy[0].completedAt
  writeFileSync(file, JSON.stringify(legacy))
  const old = new TaskStore(file)
  now = 3000
  assert.equal(old.update(id, { description: 'edited' }).completedAt, 2000)
  const reopened = old.update(id, { status: 'in_progress' }, old.get(id).revision)
  assert.equal(reopened.completedAt, undefined)
  assert.equal(old.update(id, { status: 'completed' }, reopened.revision).completedAt, 3000)
})

test('Task status requires a matching revision, including after legacy restore and reload', t => {
  const { id, file } = fixture(t)
  const data = JSON.parse(readFileSync(file, 'utf8'))
  delete data[0].revision
  writeFileSync(file, JSON.stringify(data))
  const restored = new TaskStore(file)
  const original = restored.show(id)
  assert.equal(original.revision, 1)
  assert.throws(() => restored.update(id, { status: 'completed' }), /revision/)
  const working = restored.update(id, { status: 'in_progress' }, original.revision)
  const changed = restored.update(id, { description: 'Scope expanded' })
  assert.throws(() => restored.update(id, { status: 'completed' }, working.revision), /revision/)
  const reopened = new TaskStore(file)
  assert.equal(reopened.show(id).status, 'in_progress')
  assert.equal(reopened.update(id, { status: 'blocked' }, changed.revision).revision, changed.revision + 1)
})

test('PR repository survives plan updates and changing it invalidates the old commit and test progress', t => {
  const { id, plans, draft } = fixture(t)
  draft.prs[0].repository = 'team/backend'
  const updated = plans.update(id, draft)
  assert.equal(plans.show(id).prs[0].repository, 'team/backend')
  const current = plans.setProgress(id, 'ui', 'completed', updated.revision)
  current.prs[0].repository = 'team/frontend'
  const next = plans.update(id, current)
  assert.equal(next.prs[0].commits[1].status, 'pending')
  assert.equal(next.tests[0].sinceRevision, next.revision)
  next.prs[0].repository = '  '
  assert.throws(() => plans.update(id, next), /repository/i)
})

test('phase dependencies survive approval and failed binding leaves no orphan tasks', (t) => {
  const { id, tasks, plans, draft } = fixture(t)
  const phases = [
    { id: 'one', title: 'First', dependsOn: [], commitIds: ['api'] },
    { id: 'two', title: 'Second', dependsOn: ['one'], commitIds: ['ui'] },
  ]
  const plan = plans.update(id, { ...draft, phases })
  const change = (dependsOn) => plans.update(id, { ...plan, phases: [{ ...phases[0], dependsOn }, phases[1]] })
  assert.throws(() => change(['two']), /cycle/)
  assert.throws(() => change(['missing']), /Unknown phase dependency/)
  const failure = t.mock.method(plans, 'save', () => {
    throw Error('disk full')
  })
  assert.throws(() => plans.confirm(id, plan.revision, true), /disk full/)
  failure.mock.restore()
  assert.equal(tasks.list().length, 1)
  assert.deepEqual(plans.show(id), plan)
  const approved = plans.confirm(id, plan.revision, true)
  assert.deepEqual(approved.workers[1].dependsOn, [approved.phases[0].taskId])
  assert.deepEqual(plans.show(id), approved)
  assert.deepEqual(
    approved.phases.map((p) => p.status),
    ['pending', 'pending']
  )
  assert.equal(approved.status, 'confirmed')
})

test('a direct CLI status change starts the current discussion version and survives restart and task renames', t => {
  const { WorkStore } = require('../dist/runtime/server/work-store')
  const { workStage } = require('../dist/runtime/shared/context-recovery')
  let clock = 100
  t.mock.method(Date, 'now', () => ++clock)
  const { id, plans, tasks, draft, file } = fixture(t)
  const directory = join(file, '..', 'work')
  const open = () => new WorkStore(directory, tasks, plans, () => {})
  const work = open()
  let worker = tasks.create({ parentTaskId: id, title: 'API' })
  const change = patch => {
    const before = worker.status
    worker = tasks.update(worker.id, patch, worker.revision)
    work.track(worker.id, 'task', 'Updated', undefined, undefined, before !== worker.status)
  }
  const plan = plans.update(id, { ...draft, phases: [], tests: [], prs: [],
    workers: [{ taskId: worker.id, role: 'API' }] })
  const stage = () => workStage({ ...open().show(id), discussion: { taskId: id } }, plans.show(id))
  const confirmed = plans.confirm(id, plan.revision)
  assert.equal(stage(), 'confirmed')
  change({ status: 'in_progress' })
  assert.equal(stage(), 'implementing')
  const revised = plans.update(id, { ...confirmed, approach: 'Revisit the API' })
  plans.confirm(id, revised.revision)
  change({ title: 'Renamed' })
  assert.equal(stage(), 'confirmed')
  change({ status: 'blocked' })
  assert.equal(stage(), 'implementing')
  change({ status: 'completed' })
  assert.equal(stage(), 'done')
})

test('removing only the PR repository persists the deletion and invalidates affected progress', t => {
  const { id, plans, draft } = fixture(t)
  draft.prs[0].repository = 'team/api'
  const previous = plans.update(id, draft)
  delete previous.prs[0].repository
  const saved = plans.update(id, previous)
  assert.equal(saved.revision, previous.revision + 1)
  assert.equal(plans.show(id).prs[0].repository, undefined)
  assert.equal(saved.tests[0].sinceRevision, saved.revision)
})

test('shrinking a large plan keeps its body and existing history within the plan limit', t => {
  const { id, plans, draft } = fixture(t)
  const large = plans.update(id, { ...draft, phases: [{ id: 'p', title: 'Phase', implementation: 'a'.repeat(1700000) }] })
  const updated = plans.update(id, { ...large, phases: [{ ...large.phases[0], implementation: 'b'.repeat(800000) }] })
  assert.deepEqual(updated.history.slice(0, -1), large.history)
  assert.equal(plans.show(id).phases[0].implementation.length, 800000)
})
