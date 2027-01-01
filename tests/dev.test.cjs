const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { DevManager } = require('../dist/runtime/main/dev')
const { execFileSync } = require('node:child_process')
const { linkDev, withLocalDev, localContexts } = require('../dist/runtime/runtime/dev-link')
const { parseDevPlan } = require('../dist/runtime/shared/dev')

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'munni dev-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, '통합 worktree')
  const data = join(dir, 'data')
  const file = join(dir, 'compose dev.yaml')
  const write = (path, body = 'base') => writeFileSync(join(root, path), body)
  for (const path of ['api', 'web', 'common']) mkdirSync(join(root, path), { recursive: true })
  for (const path of ['api/code', 'api/Dockerfile', 'web/code', 'web/Dockerfile', 'common/shared']) write(path)
  writeFileSync(file, 'fake')
  const plan = {
    id: 'plan', taskId: 'first', revision: 1, status: 'confirmed', groups: [{ worktree: root }],
    dev: { project: 'dev-one', composeFile: file, scenarios: ['로그인', '로그아웃'],
      services: ['api', 'web'].map(name => ({ name, worktree: root, paths: [name, 'common'] })) },
  }
  const config = {
    name: 'dev-one',
    services: {
      api: { image: 'test.local/api:dev', build: { context: root, dockerfile: 'api/Dockerfile', args: { KEY: 'RAW_SECRET' } } },
      web: { build: { context: root, dockerfile: 'web/Dockerfile' } },
      db: { image: 'postgres' },
    },
  }
  const images = {}
  const events = []
  const compose = ['compose', '--project-name', 'dev-one', '--file', file]
  const live = {}
  let seq = 0
  const id = () => (++seq).toString(16).padStart(64, '0')
  for (const name of ['api', 'web', 'db', 'legacy']) {
    live[name] = { id: id(), image: 'sha256:' + id(), state: 'running', health: 'healthy' }
  }
  const fake = { config, images, live, events, plan, root, data, write, compose, dir }
  const runner = async (args, cwd) => {
    events.push(args)
    assert.equal(cwd, dir)
    if (args[0] === 'ps') {
      assert.deepEqual(args, ['ps', '--all', '--quiet', '--no-trunc', '--filter', 'label=com.docker.compose.project=dev-one'])
      return Object.values(live).map(i => i.id).join('\n')
    }
    if (args[0] === 'inspect') {
      fake.onInspect?.()
      assert.deepEqual(args.slice(1, 4), ['--type', 'container', '--format'])
      assert.match(args[4], /\.Image/)
      assert.match(args[4], /with index \.State "Health"/)
      assert.doesNotMatch(args[4], /Env/)
      return args.slice(5).map(id => {
        const [name, row] = Object.entries(live).find(([, row]) => row.id === id)
        return [id, name, row.image, row.state, row.health, 'False'].join('\t')
      }).join('\n') + '\n'
    }
    if (args[0] === 'image') return images[args.at(-1)]
    assert.deepEqual(args.slice(0, 5), compose)
    const pinned = args[5] === '--file' && JSON.parse(readFileSync(args[6], 'utf8')).services
    const action = args[pinned ? 7 : 5], name = args.at(-1)
    if (fake.fail === action) throw new Error('RAW_SECRET')
    if (action === 'config') return JSON.stringify(config)
    assert.ok(['api', 'web'].includes(name))
    const tag = pinned && pinned[name].image
    if (action !== 'logs') assert.match(tag, /^munni-dev:/)
    if (action === 'build') {
      images[tag] = 'sha256:' + id()
      fake.onBuild?.()
    } else if (action === 'up') {
      live[name] = { id: id(), image: fake.wrongImage ? 'sha256:' + id() : images[tag], state: 'running', health: 'healthy' }
      fake.onUp?.()
    } else if (action === 'logs') {
      return 'started successfully\nPASSWORD=RAW_SECRET\nBearer RAW_SECRET\nhttps://user:RAW_SECRET@host\n'
    } else assert.fail('unexpected command')
    return ''
  }
  fake.runner = runner
  fake.restart = () => { fake.manager = new DevManager(data, runner) }
  fake.restart()
  fake.run = (action = 'inspect', extra = {}) => fake.manager.run(plan, {
    taskId: plan.taskId, planId: plan.id, revision: plan.revision, action, ...extra,
  })
  fake.deploy = async () => {
    const built = await fake.run('build')
    return built.prepared ? fake.run('deploy', { preview: built.preview }) : built
  }
  fake.mutations = () => events.filter(args => args[0] === 'compose' && (args.includes('build') || args.includes('up')))
    .map(args => [...args.slice(0, 5), ...args.slice(7)])
  fake.saved = () => readFileSync(join(data, 'dev', readdirSync(join(data, 'dev')).find(file => /^[a-f0-9]+\.json$/.test(file))), 'utf8')
  return fake
}

test('dev plan accepts only explicit Compose settings and safe service arguments', t => {
  const { plan: { dev } } = fixture(t)
  assert.deepEqual(parseDevPlan(dev), dev)
  for (const input of [{ project: '--all' }, { composeFile: 'relative' }, { command: 'up' }, { services: [] },
    { services: [dev.services[0], dev.services[0]] }, { scenarios: [null] }]) {
    assert.throws(() => parseDevPlan({ ...dev, ...input }))
  }
  for (const bad of [{ name: '--all' }, { name: 'api; echo' }, { paths: ['../other'] }, { paths: ['/etc'] },
    { worktree: '/' }, { worktree: 'repo' }, { args: ['--remove-orphans'] }]) {
    assert.throws(() => parseDevPlan({ ...dev, services: [{ ...dev.services[0], ...bad }] }))
  }
})

test('local Dev links work on drafts and stay scoped to the same revision and checkout', async t => {
  const f = fixture(t)
  const { dev, groups, ...identity } = f.plan
  const plan = { ...identity, status: 'draft', phases: [{ status: 'completed' }], workers: [], tests: [{ id: 'unit', level: 'unit' }] }
  const work = { rootId: plan.taskId, nodes: [{ id: plan.taskId, status: 'completed' }], checks: [] }
  const link = () => linkDev(f.data, plan, work, dev)
  await assert.rejects(linkDev(f.data, { ...plan, groups }, work, dev), /그룹/)
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })
  const repo = join(f.dir, 'original')
  mkdirSync(repo)
  git(repo, 'init', '-q')
  git(repo, '-c', 'user.name=Munni', '-c', 'user.email=test@example.org', 'commit', '--no-gpg-sign', '--allow-empty', '-qm', 'base')
  const target = join(f.dir, 'feature')
  git(repo, 'worktree', 'add', '-b', 'feature', target)
  writeFileSync(join(target, 'Dockerfile'), 'FROM scratch')
  writeFileSync(join(target, 'code'), 'uncommitted')
  dev.services = [{ name: 'api', worktree: target }]
  await link()
  assert.equal(plan.dev, undefined)
  const linked = withLocalDev(f.data, plan)
  assert.deepEqual(linked, { ...plan, dev })
  for (const diff of [{ id: 'other' }, { taskId: 'other' }, { revision: 2 }, { groups }]) {
    assert.equal(withLocalDev(f.data, { ...plan, ...diff }).dev, undefined)
  }
  const base = { api: { build: { context: repo } }, db: { image: 'postgres' } }
  const commands = []
  const manager = new DevManager(f.data, (args, cwd) => {
    if (args[0] !== 'compose') return f.runner(args, cwd)
    if (args[5] === 'config') return JSON.stringify({ ...f.config, services: base })
    assert.equal(args[5], '--file')
    const override = JSON.parse(readFileSync(args[6], 'utf8'))
    assert.deepEqual(override, { services: { api: { build: { context: target } } } })
    if (args[7] === 'config') return JSON.stringify({ ...f.config, services: {
      ...base, api: { image: f.config.services.api.image, ...override.services.api },
    } })
    commands.push(args[9])
    return f.runner([...args.slice(0, 5), ...args.slice(7)], cwd)
  })
  const input = { taskId: plan.taskId, planId: plan.id, revision: plan.revision, action: 'inspect' }
  const status = await manager.run(linked, input)
  assert.deepEqual(commands, [])
  assert.equal(status.services[0].change, 'unknown')
  assert.equal(status.retained.some(s => s.name === 'db'), true)
  const built = await manager.run(linked, { ...input, action: 'build' })
  const result = await manager.run(linked, { ...input, action: 'deploy', preview: built.preview })
  assert.equal(result.services[0].failure, undefined)
  assert.deepEqual(commands, ['build', 'up'])
  assert.equal(readFileSync(dev.composeFile, 'utf8'), 'fake')
  assert.equal(readFileSync(join(target, 'code'), 'utf8'), 'uncommitted')
  await assert.rejects(localContexts(f.data, linked, {}), /Compose/)
  git(target, 'switch', '-c', 'different')
  await assert.rejects(manager.run(linked, input), /브랜치/)
  assert.deepEqual(commands, ['build', 'up'])
})

test('the plan fixes the entire batch before building and only explicit deployment replaces containers', async t => {
  const f = fixture(t)
  const first = await f.run()
  assert.equal(first.label, '빌드 필요')
  assert.deepEqual(first.retained.map(s => s.name), ['db', 'legacy'])
  await f.run('verify')
  await assert.rejects(f.run('deploy', { preview: first.preview }), /이미지/)
  await assert.rejects(f.run('logs', { service: '--all' }))
  await assert.rejects(f.run('deploy', { revision: 0 }))
  assert.deepEqual(f.mutations(), [])
  const built = await f.run('build')
  assert.equal(built.label, '배포 가능')
  assert.deepEqual(f.mutations(), ['api', 'web'].map(name => [...f.compose, 'build', name]))
  const result = await f.run('deploy', { preview: built.preview })
  assert.deepEqual(result.services.map(s => s.change), ['same', 'same'])
  assert.deepEqual(f.mutations().slice(2), ['api', 'web'].map(name =>
    [...f.compose, 'up', '--detach', '--no-deps', '--no-build', '--pull', 'never', '--force-recreate', name]))
  delete f.live.web
  assert.equal((await f.run()).services[1].change, 'missing')
  assert.equal((await f.deploy()).label, '수동 확인 대기')
  assert.doesNotMatch(f.saved(), /RAW_SECRET/)
})

test('file bytes, shared inputs, config and actual image ID invalidate stale previews selectively', async t => {
  const f = fixture(t)
  const first = await f.deploy()
  f.events.length = 0
  f.write('api/code', 'edit')
  const stale = await f.run('deploy', { preview: first.preview })
  assert.match(stale.notice, /중단/)
  assert.deepEqual(stale.services.map(s => s.change), ['source', 'same'])
  assert.equal(f.mutations().length, 0)
  const latest = await f.deploy()
  assert.deepEqual(f.mutations().map(args => args.at(-1)), ['api', 'web', 'api', 'web'])
  f.live.api.image = f.live.db.image
  assert.equal((await f.run('deploy', { preview: latest.preview })).services[0].change, 'image')
  assert.equal(f.mutations().length, 4)
  f.live.api.image = latest.services[0].image
  f.config.services.web.build.args = { MODE: 'test' }
  assert.deepEqual((await f.run()).services.map(s => s.change), ['same', 'source'])
  delete f.config.services.web.build.args
  f.write('common/untracked')
  assert.deepEqual((await f.run()).services.map(s => s.change), ['source', 'source'])
  rmSync(join(f.root, 'common/untracked'))
  rmSync(join(f.root, 'common/shared'))
  assert.deepEqual((await f.run()).services.map(s => s.change), ['source', 'source'])
})

test('manual checks and service snapshots survive restart and follow workspace replacement', async t => {
  const f = fixture(t)
  const { preview } = await f.deploy()
  for (const scenario of [0, 1]) await f.run('manual', { preview, scenario, checked: true })
  f.restart()
  const after = await f.run()
  assert.equal(after.label, '검증 완료')
  assert.deepEqual(after.checks, [true, true])
  assert.equal(JSON.parse(f.saved()).services[0].build.image, f.live.api.image)
  f.plan.taskId = 'second'
  assert.equal((await f.run()).prepared, false)
  const other = await f.deploy()
  assert.deepEqual(other.checks, [false, false])
  f.plan.taskId = 'first'
  const old = await f.run('manual', { preview, scenario: 0, checked: true })
  assert.match(old.notice, /중단/)
  assert.deepEqual(old.checks, [false, false])
  assert.equal(old.services[0].owner, 'second')
  assert.equal(old.services[0].change, 'workspace')
})

test('health, logs and failures are bounded, reverified and kept separate from build success', async t => {
  const f = fixture(t)
  await f.deploy()
  f.write('web/new')
  const original = f.live.web.image
  for (const stage of ['build', 'up']) {
    f.fail = stage
    const failed = await f.deploy()
    assert.equal(failed.label, stage === 'up' ? '배포 실패' : '빌드 실패')
    assert.doesNotMatch(JSON.stringify(failed), /RAW_SECRET/)
    f.restart()
    assert.equal((await f.run()).label, failed.label)
    assert.equal(JSON.parse(f.saved()).services[1].build.image, original)
  }
  f.fail = undefined
  f.wrongImage = true
  assert.match((await f.deploy()).services[0].failure, /이미지/)
  f.wrongImage = false
  assert.equal((await f.deploy()).services[1].failure, undefined)
  f.events.length = 0
  f.live.web.health = 'starting'
  assert.equal((await f.run('verify')).label, '시작 중')
  f.live.web.health = 'unhealthy'
  const bad = await f.run('verify')
  assert.equal(bad.label, '상태 확인 필요')
  await assert.rejects(f.run('manual', { preview: bad.preview, scenario: 0, checked: true }))
  const logs = await f.run('logs', { service: 'web' })
  assert.match(logs.logs.text, /started successfully/)
  assert.doesNotMatch(JSON.stringify(logs), /RAW_SECRET/)
  assert.doesNotMatch(f.saved(), /RAW_SECRET|started successfully/)
  f.live.web.health = 'healthy'
  assert.equal((await f.run('verify')).label, '수동 확인 대기')
  assert.deepEqual(f.mutations(), [])
})

test('invalid contexts and absent Compose projects cannot start services', async t => {
  const f = fixture(t)
  const preview = (await f.run()).preview
  f.plan.groups[0].worktree = f.dir
  await assert.rejects(f.run(), /worktree/)
  f.plan.groups[0].worktree = f.root
  symlinkSync(f.dir, join(f.root, 'outside'))
  const api = f.config.services.api
  api.build.context = join(f.root, 'outside')
  await assert.rejects(f.run(), /worktree/)
  api.build.context = f.root
  f.config.services.api = f.config.services.db
  await assert.rejects(f.run(), /worktree/)
  f.config.services.api = api
  for (const name of Object.keys(f.live)) delete f.live[name]
  await assert.rejects(f.run('deploy', { preview }), /기존 Compose/)
  assert.equal(f.mutations().length, 0)
})

test('a change during a first build blocks up and leaves the baseline unknown', async t => {
  const f = fixture(t)
  delete f.plan.dev.services[0].paths
  f.onBuild = () => f.write('untracked')
  const first = await f.deploy()
  assert.match(first.services[0].failure, /중단/)
  assert.equal(first.services[0].change, 'unknown')
  assert.deepEqual(f.mutations(), [[...f.compose, 'build', 'api']])
})

test('health changes do not cancel deployment, replacing an unrelated container stops remaining replacements', async t => {
  const f = fixture(t)
  f.onBuild = () => { f.live.api.health = 'starting'; f.onBuild = undefined }
  const first = await f.deploy()
  assert.deepEqual(first.services.map(s => s.change), ['same', 'same'])
  f.events.length = 0
  f.write('common/new')
  f.onBuild = undefined
  f.onUp = () => { f.live.web.id = 'a'.repeat(64) }
  const partial = await f.deploy()
  assert.match(partial.notice, /중단/)
  assert.deepEqual(f.mutations().map(args => args.at(-1)), ['api', 'web', 'api'])
  assert.deepEqual(partial.services.map(s => s.change), ['same', 'source'])
})

test('after reverting a failed edit, verify can confirm the last successful image without rebuilding', async t => {
  const f = fixture(t)
  await f.deploy()
  f.fail = 'build'
  f.write('api/code', 'bad')
  assert.equal((await f.deploy()).label, '빌드 실패')
  f.write('api/code')
  f.events.length = 0
  assert.equal((await f.run('verify')).label, '수동 확인 대기')
  assert.deepEqual(f.mutations(), [])
})

test('deployment waits for selected containers to leave starting and verifies the running image', async t => {
  const f = fixture(t)
  f.plan.dev.services.pop()
  let checks = 0
  f.onUp = () => {
    f.live.api.health = 'starting'
    f.onInspect = () => {
      if (++checks === 2) f.live.api.health = 'healthy'
    }
  }
  f.live.db.health = 'starting'
  const result = await f.deploy()
  assert.equal(checks, 3)
  assert.equal(result.services[0].health, 'healthy')
  assert.equal(result.prepared, true)
  assert.deepEqual(f.mutations().map(args => args.at(-1)), ['api', 'api'])
})

test('a source edit during health polling prevents reuse of the built images', async t => {
  const f = fixture(t)
  f.onUp = () => {
    if (f.mutations().at(-1).at(-1) !== 'web') return
    f.live.api.health = 'starting'
    let polls = 0
    f.onInspect = () => {
      if (++polls === 2) {
        f.write('web/code', 'edited while waiting')
        f.live.api.health = 'healthy'
      }
    }
  }
  const status = await f.deploy()
  assert.equal(status.label, '빌드 필요')
  assert.equal(status.prepared, false)
  assert.equal(status.preview, (await f.run()).preview)
})

test('explicit redeployment reuses the verified images for every planned service across restart', async t => {
  const f = fixture(t)
  await f.deploy()
  f.restart()
  const current = await f.run()
  f.events.length = 0
  const again = await f.run('deploy', { preview: current.preview })
  assert.deepEqual(f.mutations().map(args => args.slice(-2)), [['--force-recreate', 'api'], ['--force-recreate', 'web']])
  assert.notEqual(again.preview, current.preview)
  f.write('web/code', 'next')
  const stale = await f.run('deploy', { preview: again.preview })
  assert.match(stale.notice, /중단/)
  await assert.rejects(f.run('deploy', { preview: stale.preview }), /다시 빌드/)
  assert.equal(f.mutations().length, 2)
})

test('a mismatched tag even on the last image blocks the entire deployment before up', async t => {
  const f = fixture(t)
  const built = await f.run('build')
  const [{ artifacts }] = Object.values(JSON.parse(f.saved()).batches)
  f.images[artifacts[1].tag] = f.live.db.image
  await assert.rejects(f.run('deploy', { preview: built.preview }), /이미지가 바뀌/)
  assert.equal(f.mutations().some(args => args.includes('up')), false)
  f.plan.revision++
  assert.equal((await f.run()).prepared, false)
})

test('Dev panel shows progress only for deployment and offers redeployment only after readiness', async t => {
  require('./helpers/register-renderer.cjs')
  const { DevPanel } = require('../src/renderer/DevPanel')
  const { createElement } = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const f = fixture(t)
  const render = (status, props = {}) => renderToStaticMarkup(createElement(DevPanel, {
    status, plan: f.plan, busy: false, requestFix: assert.fail, run: assert.fail, ...props,
  }))
  const first = await f.run()
  assert.match(render(first, { busy: true, deploying: true }), /class="primary-button" disabled="">배포 중<\/button>/)
  assert.doesNotMatch(render(first, { busy: true }), /배포 중|재배포/)
  const done = await f.deploy()
  assert.match(render(done), /교체 · api, web.*유지 · db, legacy.*class="primary-button">재배포<\/button>/s)
  for (const health of ['starting', 'unhealthy', 'healthy']) {
    f.live.api.health = health
    const html = render(await f.run())
    assert.equal(html.includes('재배포'), health === 'healthy')
  }
  f.live.api.health = ''
  assert.match(render(await f.run()), /재배포/)
  f.fail = 'build'
  const failed = await f.run('build')
  assert.equal(failed.label, '빌드 실패')
  assert.doesNotMatch(render(failed), /재배포|배포 중/)
})

test('Dev panel renders an explicit preview and never triggers a deployment while rendering', async t => {
  require('./helpers/register-renderer.cjs')
  const { DevPanel } = require('../src/renderer/DevPanel')
  const { createElement } = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const f = fixture(t)
  const render = status => renderToStaticMarkup(createElement(DevPanel, {
    status, plan: f.plan, busy: false, requestFix: assert.fail, run: assert.fail,
  }))
  const first = render(await f.run())
  assert.match(first, /변경 재조회/)
  assert.doesNotMatch(first, /첫 빌드에 포함|변경된 서비스 모두 빌드에 포함/)
  assert.match(first, /class="primary-button" disabled="">배포 실행 \(2\)/)
  assert.match(first, /유지 · db, legacy/)
  await f.deploy()
  f.write('api/code', 'edit')
  f.live.web.health = 'unhealthy'
  const status = await f.run()
  const changed = render(status)
  assert.match(changed, /교체 · api, web/)
  assert.match(changed, /유지 · db, legacy/)
  f.plan.status = 'draft'
  const warning = renderToStaticMarkup(createElement(DevPanel, {
    status, plan: f.plan, busy: false, requestFix: assert.fail, run: assert.fail,
    testWarnings: [{ id: 'flow', label: '통합 · 생략 · 전체 흐름' }, { id: 'title', label: '단위 · 실패 · 제목' }],
  }))
  assert.match(warning, /통과하지 않은 테스트 2건.*생략 · 전체 흐름.*실패 · 제목.*class="primary-button" disabled="">배포 실행 \(2\)/s)
  assert.doesNotMatch(warning, /확정/)
  assert.doesNotMatch(changed, /배포 전 확인 필요/)
  assert.match(changed, /수정 요청/)
  assert.match(changed, /로그인/)
  assert.doesNotMatch(render({ ...status, revision: 0 }), /배포 실행/)
})

test('a plan change between build and up keeps existing services running', async t => {
  const f = fixture(t)
  const current = await f.run('build')
  let checked = 0
  const result = await f.manager.run(f.plan, { taskId: f.plan.taskId, planId: f.plan.id, revision: 1,
    action: 'deploy', preview: current.preview }, async () => {
    if (++checked === 2) throw new Error('계획이 변경됐어요.')
  })
  assert.equal(checked, 2)
  assert.match(result.services[0].failure, /계획/)
  assert.equal(f.events.some(args => args.includes('up')), false)
})

test('Dev waits for the assigned task and treats unit test status as a warning', () => {
  const { devBlocker, unpassedTests } = require('../dist/runtime/shared/dev')
  const plan = { taskId: 'parent', status: 'confirmed', workers: [{ taskId: 'child' }],
    phases: [{ taskId: 'child', title: '구현', status: 'completed' }], tests: [{ id: 'unit', level: 'unit', name: '저장' }] }
  const work = { rootId: 'parent', nodes: [{ id: 'child', status: 'pending' }],
    checks: [{ planTaskId: 'parent', id: 'unit', status: 'stale' }] }
  assert.match(devBlocker(plan, work), /작업 완료 대기/)
  work.nodes[0].status = 'completed'
  assert.equal(devBlocker(plan, work), undefined)
  assert.equal(unpassedTests(plan, work)[0].label, '단위 · 재검증 필요 · 저장')
  work.checks[0].status = 'passed'
  assert.deepEqual(unpassedTests(plan, work), [])
})

test('Dev and the Tree agree on unfinished commits or a standalone Task without phases', () => {
  const { devBlocker } = require('../dist/runtime/shared/dev')
  const { implementationComplete } = require('../dist/runtime/shared/work')
  const task = { id: 'root', status: 'in_progress' }
  const work = { rootId: task.id, nodes: [task] }
  const plan = { taskId: task.id, goal: '로그인', phases: [], workers: [], prs: [] }
  const check = done => {
    assert.equal(implementationComplete(plan, () => task.status), done)
    assert.equal(devBlocker(plan, work) === undefined, done)
  }
  check(false)
  task.status = 'completed'
  check(true)
  const commit = { message: '인증 추가', status: 'pending' }
  plan.prs.push({ commits: [commit] })
  check(false)
  commit.status = 'completed'
  check(true)
})

function devRequest(t) {
  const f = fixture(t)
  const { plan } = f
  const { runDev } = require('../dist/runtime/main/plan-dev')
  const tests = [{ id: 'unit', level: 'unit', name: '저장' },
    { id: 'flow', level: 'integration', name: '조회' }, { id: 'legacy', type: 'E2E', name: '이동' }]
  Object.assign(plan, { tests, phases: [{ status: 'completed', title: 'API' }], workers: [] })
  const checks = tests.map(test => ({ id: test.id, planTaskId: plan.taskId, status: 'passed' }))
  const work = { rootId: plan.taskId, nodes: [], checks }
  const request = async method => {
    if (method === 'plan.show') return structuredClone(plan)
    assert.equal(method, 'work.show')
    return structuredClone(work)
  }
  const send = async (confirm, action = 'deploy') => runDev(request, f.manager, {
    taskId: plan.taskId, planId: plan.id, revision: plan.revision, action,
    preview: (await f.run()).preview,
  }, confirm)
  return { f, send, checks, work, request }
}

test('Dev asks once per deployment, keeps skipped and missing results, and changes nothing on cancel', async t => {
  const { f, send, checks, work } = devRequest(t)
  f.plan.status = 'draft'
  checks[0].status = 'stale'
  checks[1].status = 'skipped'
  checks[2].planTaskId = 'other'
  await send(assert.fail, 'build')
  f.events.length = 0
  const before = structuredClone(work)
  await send(assert.fail, 'inspect')
  await send(assert.fail, 'verify')
  await assert.rejects(send(), /배포 전 확인/)
  const cancel = await send(async (project, issues) => {
    assert.equal(project, 'dev-one')
    assert.deepEqual(issues, ['단위 · 재검증 필요 · 저장', '통합 · 생략 · 조회', '통합 · 미실행 · 이동'])
    return false
  })
  assert.match(cancel.notice, /취소/)
  assert.deepEqual(f.mutations(), [])
  let prompts = 0
  const deployed = await send(async () => { prompts++; return true })
  assert.equal(prompts, 1)
  assert.deepEqual(f.mutations().map(args => args[5]), ['up', 'up'])
  const manual = await f.run('manual', { preview: deployed.preview, scenario: 0, checked: true })
  assert.equal(manual.checks[0], true)
  assert.equal(f.plan.status, 'draft')
  assert.deepEqual(work, before)
  f.write('api/code', 'update')
  await send(async () => { prompts++; return false })
  assert.equal(prompts, 2)
  assert.equal(f.mutations().length, 2)
})

test('Dev blocks unfinished tasks and needs no prompt for passing tests', async t => {
  const { f, send, checks } = devRequest(t)
  checks[1].status = 'failed'
  f.plan.phases[0].status = 'pending'
  await assert.rejects(send(assert.fail), /작업 완료 대기/)
  f.plan.phases[0].status = 'completed'
  assert.deepEqual(f.mutations(), [])
  checks[1].status = 'passed'
  await send(assert.fail, 'build')
  await send(assert.fail)
  assert.equal(f.mutations().length, 4)
})

test('a failed unit test alone asks before deployment, and unrelated worktrees do not block it', async t => {
  const { f, send, checks } = devRequest(t)
  f.plan.groups.push({ repository: join(f.dir, 'desktop'), worktree: join(f.dir, 'not-deployed') })
  checks[0].status = 'failed'
  await send(async (_, issues) => {
    assert.deepEqual(issues, ['단위 · 실패 · 저장'])
    return false
  })
  assert.deepEqual(f.mutations(), [])
  await send(assert.fail, 'build')
  const deployed = await send(async () => true)
  assert.deepEqual(f.mutations().map(args => args.at(-1)), ['api', 'web', 'api', 'web'])
  assert.deepEqual(deployed.services.map(s => s.change), ['same', 'same'])
  assert.equal(checks[0].status, 'failed')
})

test('Dev stops before build or replacement when test results change after consent', async t => {
  const { f, send, checks } = devRequest(t)
  checks[1].status = 'stale'
  await assert.rejects(send(async (_, issues) => {
    assert.deepEqual(issues, ['통합 · 재검증 필요 · 조회'])
    checks[1].status = 'failed'
    return true
  }), /테스트 결과가 바뀌/)
  assert.deepEqual(f.mutations(), [])
  await send(assert.fail, 'build')
  f.events.length = 0
  await assert.rejects(send(async (_, issues) => {
    f.onInspect = () => { checks[1].last = { seq: 55 } }
    assert.deepEqual(issues, ['통합 · 실패 · 조회'])
    return true
  }), /테스트 결과가 바뀌/)
  assert.deepEqual(f.mutations(), [])
})

test('implementation delivery freezes the batch, waits for all work and evidence, and resumes without opening Tree', async t => {
  const { DevBuilds } = require('../dist/runtime/main/dev-builds')
  const { f, checks, request } = devRequest(t)
  const { plan } = f
  plan.status = 'draft'
  plan.history = [{ revision: 1 }]
  const target = { taskId: plan.taskId, planId: plan.id, revision: plan.revision, sessionId: 'main' }
  let rejected = true
  const events = []
  const client = async (method, params) => {
    if (method !== 'plan.implementAssigned') return request(method)
    assert.deepEqual(params, target)
    if (rejected) throw new Error('no terminal')
  }
  const open = () => new DevBuilds(client, f.manager, () => events.push(withLocalDev(f.data, plan).devBuild.state))
  const queue = open()
  await assert.rejects(queue.implement(target), /no terminal/)
  assert.equal(withLocalDev(f.data, plan).devBuild, undefined)
  rejected = false
  await queue.implement(target)
  await queue.check()
  assert.deepEqual(events, ['waiting'])
  plan.status = 'confirmed'
  plan.revision++
  plan.phases[0].status = 'pending'
  await queue.check()
  plan.phases[0].status = 'completed'
  plan.revision++
  for (const status of ['failed', 'skipped', 'not_run', 'stale']) {
    checks[0].status = status
    await queue.check()
  }
  assert.deepEqual(f.mutations(), [])
  checks[0].status = 'passed'
  const resumed = open()
  await Promise.all([resumed.check(), resumed.check()])
  await resumed.check()
  assert.deepEqual(events, ['waiting', 'building', 'ready'])
  assert.deepEqual(f.mutations().map(args => args.slice(-2)), [['build', 'api'], ['build', 'web']])
  assert.equal((await f.run()).prepared, true)
  assert.equal(plan.devBuild, undefined)
  plan.history.push({ revision: ++plan.revision })
  assert.equal(withLocalDev(f.data, plan).devBuild, undefined)
})

test('a revised plan cannot start a previous automatic build and an image failure requires a retry', async t => {
  const { DevBuilds } = require('../dist/runtime/main/dev-builds')
  const { f, request } = devRequest(t)
  const queue = new DevBuilds(async method => method === 'plan.implementAssigned' ? undefined : request(method), f.manager, () => {})
  const target = { taskId: f.plan.taskId, planId: f.plan.id, revision: 1, sessionId: 'main' }
  await queue.implement(target)
  f.plan.history = [{ revision: ++f.plan.revision }]
  await queue.check()
  assert.deepEqual(f.mutations(), [])
  target.revision = f.plan.revision
  await queue.implement(target)
  f.fail = 'build'
  await queue.check()
  f.fail = undefined
  await queue.check()
  assert.equal(withLocalDev(f.data, f.plan).devBuild.state, 'failed')
  assert.equal(f.mutations().length, 1)
  const retry = await queue.build({ ...target, action: 'build' })
  assert.equal(retry.prepared, true)
  assert.equal(withLocalDev(f.data, f.plan).devBuild.state, 'ready')
})

test('automatic discovery deduplicates final worktrees, excludes infrastructure and flags non-Docker repos', async t => {
  const f = fixture(t)
  const { discoverTargets } = require('../dist/runtime/main/dev-discovery')
  const { saveTargets } = require('../dist/runtime/runtime/dev-targets')
  const repository = join(f.root, 'api')
  const worktree = join(f.dir, 'final')
  const plan = { ...f.plan, dev: undefined, groups: [
    { repository, worktree }, { repository, worktree },
    { repository: join(f.root, 'common'), worktree: join(f.dir, 'other') },
  ] }
  const listed = [{ Name: 'dev-one', ConfigFiles: f.plan.dev.composeFile }]
  const discover = () => discoverTargets(f.data, plan, async args => {
    if (args[1] === 'ls') return JSON.stringify(listed)
    assert.deepEqual(args, [...f.compose, 'config', '--format', 'json'])
    return JSON.stringify({ name: 'dev-one', services: {
      db: { image: 'postgres' }, api: { build: { context: repository } }, unused: { build: { context: f.root } },
    } })
  })
  const found = await discover()
  assert.deepEqual(found.dev.services, [{ name: 'api', worktree }])
  assert.deepEqual(found.build.manual, ['common'])
  assert.equal(found.build.redirect, true)
  saveTargets(f.data, found)
  assert.deepEqual(withLocalDev(f.data, plan).dev, found.dev)
  assert.equal(plan.dev, undefined)
  listed.push(listed[0])
  const fallback = await discover()
  assert.equal(fallback.build.buildOnly, true)
  const generated = JSON.parse(readFileSync(fallback.dev.composeFile, 'utf8'))
  assert.deepEqual(Object.values(generated.services), [{ build: { context: worktree } }])
  const manual = await f.manager.discover({ ...plan, groups: plan.groups.slice(-1) })
  assert.equal(manual.build.state, 'manual')
  assert.equal(manual.dev, undefined)
})

test('Dockerfile-only projects build without an existing container and cannot replace any service', async t => {
  const f = fixture(t)
  const root = join(f.root, 'api')
  const plan = { ...f.plan, dev: undefined, groups: [{ repository: root, worktree: root }] }
  const commands = []
  const manager = new DevManager(f.data, async args => {
    commands.push(args)
    if (args[1] === 'ls') return '[]'
    if (args[0] === 'image') return 'sha256:' + 'a'.repeat(64)
    if (args.includes('config')) return JSON.stringify({ name: args[2], ...JSON.parse(readFileSync(args[4], 'utf8')) })
    if (args.includes('build')) return ''
    throw new Error('Unexpected Docker operation')
  })
  const targets = await manager.discover(plan)
  const local = { ...plan, dev: targets.dev, devBuild: targets.build }
  const input = { taskId: plan.taskId, planId: plan.id, revision: plan.revision, action: 'build' }
  const result = await manager.run(local, input)
  assert.equal(result.label, '빌드 완료')
  assert.equal(result.prepared, true)
  await assert.rejects(manager.run(local, { ...input, action: 'deploy', preview: result.preview }), /Compose/)
  assert.equal(commands.some(args => args.includes('up') || args[0] === 'ps'), false)
})

test('a Spring Boot COPY prepares the executable JAR before fingerprinting and prevents deployment of a changed JAR', async t => {
  const f = fixture(t)
  f.plan.dev.services = [{ name: 'api', worktree: f.root }]
  f.write('api/Dockerfile', 'FROM jdk\nCOPY build/libs/*.jar server.jar\n')
  f.write('gradlew')
  f.write('build.gradle.kts', 'plugins { id("org.springframework.boot") }')
  mkdirSync(join(f.root, 'build/libs'), { recursive: true })
  let calls = 0
  f.manager = new DevManager(f.data, f.runner, async (args, cwd) => {
    calls++
    assert.equal(cwd, f.root)
    assert.deepEqual(args, ['bootJar'])
    assert.deepEqual(f.mutations(), [])
    f.write('build/libs/server.jar', 'generated')
  })
  const built = await f.run('build')
  assert.equal(calls, 1)
  assert.equal(built.prepared, true)
  f.write('build/libs/server.jar', 'swapped')
  const blocked = await f.run('deploy', { preview: built.preview })
  assert.match(blocked.notice, /중단/)
  assert.equal(blocked.prepared, false)
  assert.deepEqual(f.mutations().map(args => args[5]), ['build'])
})

test('a build in another workspace keeps the first workspace image IDs available for explicit deployment', async t => {
  const f = fixture(t)
  const first = await f.run('build')
  f.plan.taskId = 'second'
  const second = await f.run('build')
  assert.notEqual(first.services[0].preparedImage, second.services[0].preparedImage)
  f.plan.taskId = 'first'
  f.restart()
  const preview = await f.run()
  assert.equal(preview.prepared, true)
  assert.equal(preview.services[0].preparedImage, first.services[0].preparedImage)
  const deployed = await f.run('deploy', { preview: preview.preview })
  assert.deepEqual(deployed.services.map(s => s.image), first.services.map(s => s.preparedImage))
})

test('Tree explains Docker defaults, automatic test gating and non-Docker guidance before opening deployment', t => {
  require('./helpers/register-renderer.cjs')
  const { useDev } = require('../src/renderer/useDev')
  const { createElement } = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const { f, checks, work } = devRequest(t)
  f.plan.groups[0].repository = f.dir
  function View({ plan }) {
    const { label, panel } = useDev({ plan }, true, true, [], work)
    return createElement('section', null, label, panel)
  }
  const view = changes => renderToStaticMarkup(createElement(View, { plan: { ...f.plan, ...changes } }))
  assert.match(view({ dev: undefined, status: 'draft' }), /대상 확정 대기.*계획대로 구현.*Dockerfile/s)
  assert.match(view({ dev: undefined, devBuild: { state: 'manual', manual: ['desktop'] } }), /메인 에이전트.*desktop/s)
  checks[0].status = 'failed'
  const waiting = view({ devBuild: { state: 'waiting', manual: ['desktop'] } })
  assert.match(waiting, /테스트 통과 대기.*desktop.*실패 · 저장/s)
  assert.doesNotMatch(waiting, /배포 실행|이미지 빌드/)
  assert.match(view({ devBuild: { state: 'building', manual: [] } }), /빌드 중/)
})

test('inspection disables deployment if the stored private tag has been removed', async t => {
  const f = fixture(t)
  await f.run('build')
  delete f.images[Object.keys(f.images)[0]]
  const inspected = await f.run()
  assert.equal(inspected.prepared, false)
  assert.match(inspected.notice, /다시 빌드/)
})

test('a delayed queue read cannot discard a newer implementation approval', async t => {
  const { DevBuilds } = require('../dist/runtime/main/dev-builds')
  const { f, request } = devRequest(t)
  const { plan } = f
  plan.status = 'draft'
  const target = () => ({ taskId: plan.taskId, planId: plan.id, revision: plan.revision, sessionId: 'main' })
  let release
  let defer = false
  const client = async method => {
    if (method === 'plan.implementAssigned') return
    const result = request(method)
    if (defer && method === 'plan.show') {
      defer = false
      await new Promise(resolve => { release = resolve })
    }
    return result
  }
  const queue = new DevBuilds(client, f.manager, () => {})
  await queue.implement(target())
  defer = true
  const older = queue.check()
  plan.history = [{ revision: ++plan.revision }]
  await queue.implement(target())
  release()
  await older
  assert.equal(withLocalDev(f.data, plan).devBuild?.state, 'waiting')
  plan.status = 'confirmed'
  await queue.check()
  assert.equal(withLocalDev(f.data, plan).devBuild?.state, 'ready')
})

test('a superseded build cannot publish its result to a new set of Dev targets', async t => {
  const { DevBuilds } = require('../dist/runtime/main/dev-builds')
  const { f, request } = devRequest(t)
  const { plan } = f
  const target = { taskId: plan.taskId, planId: plan.id, revision: plan.revision, sessionId: 'main' }
  const client = async method => method === 'plan.implementAssigned' ? undefined : request(method)
  const queue = new DevBuilds(client, f.manager, () => {})
  let finish
  const started = new Promise(resolve => {
    f.manager.run = () => new Promise(done => { finish = done; resolve() })
  })
  await queue.implement(target)
  const older = queue.check()
  await started
  // A new Compose project can be discovered on another delivery of the same plan.
  const discover = f.manager.discover.bind(f.manager)
  f.manager.discover = async plan => {
    const targets = await discover(plan)
    targets.dev.project = 'replacement'
    return targets
  }
  await queue.implement(target)
  finish({ prepared: true, services: [] })
  await older
  const current = withLocalDev(f.data, plan)
  assert.equal(current.dev.project, 'replacement')
  assert.equal(current.devBuild.state, 'waiting')
  plan.status = 'draft'
  await queue.check()
})

test('damaged target files cannot stop other jobs from loading at app startup', async t => {
  const { pendingTargets, saveTargets } = require('../dist/runtime/runtime/dev-targets')
  const f = fixture(t)
  const target = await f.manager.discover(f.plan)
  saveTargets(f.data, target)
  const folder = join(f.data, 'dev-targets')
  writeFileSync(join(folder, 'broken.json'), '{')
  writeFileSync(join(folder, '%.json'), '{}')
  writeFileSync(join(folder, 'other.json'), JSON.stringify({ ...target, taskId: 'not-other' }))
  writeFileSync(join(folder, 'partial.json'), JSON.stringify({ dev: target.dev }))
  assert.deepEqual(pendingTargets(f.data), [f.plan.taskId])
  assert.equal(readFileSync(join(folder, 'broken.json'), 'utf8'), '{')
})

test('a source edit during Gradle cannot be recorded as input to an already generated JAR', async t => {
  const f = fixture(t)
  f.plan.dev.services = [{ name: 'api', worktree: f.root }]
  f.write('api/Dockerfile', 'FROM jdk\nCOPY build/libs/*.jar server.jar\n')
  f.write('gradlew')
  f.write('build.gradle.kts', 'plugins { java }')
  let changed = false
  f.manager = new DevManager(f.data, f.runner, async () => {
    mkdirSync(join(f.root, 'build/libs'), { recursive: true })
    mkdirSync(join(f.root, '.gradle'), { recursive: true })
    f.write('build/libs/server.jar', changed ? 'new JAR' : 'compiled before edit')
    f.write('.gradle/cache', changed ? 'warm' : 'cold')
    f.write('api/code', 'updated source')
    changed = true
  })
  const first = await f.run('build')
  assert.equal(first.prepared, false)
  assert.match(first.services[0].failure, /입력/)
  assert.deepEqual(f.mutations(), [])
  const retry = await f.run('build')
  assert.equal(retry.prepared, true)
  assert.equal(f.mutations().length, 1)
})
