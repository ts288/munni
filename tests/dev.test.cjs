const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { DevManager } = require('../dist/runtime/main/dev')
const { execFileSync } = require('node:child_process')
const { linkDev, withLocalDev, localContexts } = require('../dist/runtime/runtime/dev-link')
const { parseDevPlan, deployTargets } = require('../dist/runtime/shared/dev')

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
  const fake = { config, live, events, plan, root, data, write, compose, dir }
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
    const action = args[5], name = args.at(-1)
    if (fake.fail === action) throw new Error('RAW_SECRET')
    if (action === 'config') return JSON.stringify(config)
    assert.ok(['api', 'web'].includes(name))
    const tag = config.services[name].image ?? 'dev-one-' + name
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
  fake.deploy = async (initial = []) => fake.run('deploy', { preview: (await fake.run()).preview, initial })
  fake.mutations = () => events.filter(args => ['build', 'up'].includes(args[5]))
  fake.saved = () => readFileSync(join(data, 'dev', readdirSync(join(data, 'dev'))[0]), 'utf8')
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
    commands.push(args[7])
    return f.runner([...args.slice(0, 5), ...args.slice(7)], cwd)
  })
  const input = { taskId: plan.taskId, planId: plan.id, revision: plan.revision, action: 'inspect' }
  const status = await manager.run(linked, input)
  assert.deepEqual(commands, [])
  assert.equal(status.services[0].change, 'unknown')
  assert.equal(status.retained.some(s => s.name === 'db'), true)
  const result = await manager.run(linked, { ...input, action: 'deploy', preview: status.preview, initial: ['api'] })
  assert.equal(result.services[0].failure, undefined)
  assert.deepEqual(commands, ['build', 'up'])
  assert.equal(readFileSync(dev.composeFile, 'utf8'), 'fake')
  assert.equal(readFileSync(join(target, 'code'), 'utf8'), 'uncommitted')
  await assert.rejects(localContexts(f.data, linked, {}), /Compose/)
  git(target, 'switch', '-c', 'different')
  await assert.rejects(manager.run(linked, input), /브랜치/)
  assert.deepEqual(commands, ['build', 'up'])
})

test('inspection and verification never deploy, unknown builds need opt-in and retained services are real', async t => {
  const f = fixture(t)
  const first = await f.run()
  assert.equal(first.label, '첫 빌드 대상 선택')
  assert.deepEqual(first.retained.map(s => s.name), ['db', 'legacy'])
  assert.equal(deployTargets(first.services).length, 0)
  await f.run('verify')
  await f.run('deploy', { preview: first.preview })
  await assert.rejects(f.run('deploy', { preview: first.preview, initial: ['db'] }))
  await assert.rejects(f.run('logs', { service: '--all' }))
  await assert.rejects(f.run('deploy', { revision: 0 }))
  assert.deepEqual(f.mutations(), [])
  const onlyApi = await f.deploy(['api'])
  assert.deepEqual(onlyApi.services.map(s => s.change), ['same', 'unknown'])
  assert.deepEqual(f.mutations(), [
    [...f.compose, 'build', 'api'],
    [...f.compose, 'up', '--detach', '--no-deps', '--no-build', '--pull', 'never', 'api'],
  ])
  delete f.live.web
  assert.equal((await f.run()).services[1].change, 'missing')
  assert.equal((await f.deploy()).label, '수동 확인 대기')
  assert.doesNotMatch(f.saved(), /RAW_SECRET/)
})

test('file bytes, shared inputs, config and actual image ID invalidate stale previews selectively', async t => {
  const f = fixture(t)
  const first = await f.deploy(['api', 'web'])
  f.events.length = 0
  f.write('api/code', 'edit')
  const stale = await f.run('deploy', { preview: first.preview })
  assert.match(stale.notice, /중단/)
  assert.deepEqual(stale.services.map(s => s.change), ['source', 'same'])
  assert.equal(f.mutations().length, 0)
  const latest = await f.deploy()
  assert.deepEqual(f.mutations().map(args => args.at(-1)), ['api', 'api'])
  f.live.api.image = f.live.db.image
  assert.equal((await f.run('deploy', { preview: latest.preview })).services[0].change, 'image')
  assert.equal(f.mutations().length, 2)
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
  const { preview } = await f.deploy(['api', 'web'])
  for (const scenario of [0, 1]) await f.run('manual', { preview, scenario, checked: true })
  f.restart()
  const after = await f.run()
  assert.equal(after.label, '검증 완료')
  assert.deepEqual(after.checks, [true, true])
  assert.equal(JSON.parse(f.saved()).services[0].build.image, f.live.api.image)
  f.plan.taskId = 'second'
  assert.equal((await f.run()).label, '다른 Workspace')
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
  await f.deploy(['api', 'web'])
  f.write('web/new')
  const original = f.live.web.image
  for (const stage of ['build', 'up']) {
    f.fail = stage
    const failed = await f.deploy()
    assert.equal(failed.label, '배포 실패')
    assert.doesNotMatch(JSON.stringify(failed), /RAW_SECRET/)
    f.restart()
    assert.equal((await f.run()).label, '배포 실패')
    assert.equal(JSON.parse(f.saved()).services[1].build.image, original)
  }
  f.fail = undefined
  f.wrongImage = true
  assert.match((await f.deploy()).services[1].failure, /이미지/)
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
  await assert.rejects(f.run('deploy', { preview, initial: ['api'] }), /기존 Compose/)
  assert.equal(f.mutations().length, 0)
})

test('a change during a first build blocks up and leaves the baseline unknown', async t => {
  const f = fixture(t)
  delete f.plan.dev.services[0].paths
  f.onBuild = () => f.write('untracked')
  const first = await f.deploy(['api'])
  assert.match(first.services[0].failure, /중단/)
  assert.equal(first.services[0].change, 'unknown')
  assert.deepEqual(f.mutations(), [[...f.compose, 'build', 'api']])
})

test('health changes do not cancel deployment, replacing an unrelated container stops remaining builds', async t => {
  const f = fixture(t)
  f.onBuild = () => { f.live.api.health = 'starting'; f.onBuild = undefined }
  const first = await f.deploy(['api', 'web'])
  assert.deepEqual(first.services.map(s => s.change), ['same', 'same'])
  f.events.length = 0
  f.write('common/new')
  f.onBuild = undefined
  f.onUp = () => { f.live.web.id = 'a'.repeat(64) }
  const partial = await f.deploy()
  assert.match(partial.notice, /중단/)
  assert.deepEqual(f.mutations().map(args => args.at(-1)), ['api', 'api'])
  assert.deepEqual(partial.services.map(s => s.change), ['same', 'source'])
})

test('after reverting a failed edit, verify can confirm the last successful image without rebuilding', async t => {
  const f = fixture(t)
  await f.deploy(['api', 'web'])
  f.fail = 'build'
  f.write('api/code', 'bad')
  assert.equal((await f.deploy()).label, '배포 실패')
  f.write('api/code')
  f.events.length = 0
  assert.equal((await f.run('verify')).label, '수동 확인 대기')
  assert.deepEqual(f.mutations(), [])
})

test('deployment waits for selected containers to leave starting and verifies the running image', async t => {
  const f = fixture(t)
  let checks = 0
  f.onUp = () => {
    f.live.api.health = 'starting'
    f.onInspect = () => {
      if (++checks === 2) f.live.api.health = 'healthy'
    }
  }
  f.live.db.health = 'starting'
  const result = await f.deploy(['api'])
  assert.equal(checks, 3)
  assert.equal(result.services[0].health, 'healthy')
  assert.deepEqual(result.lastDeployment, ['api'])
  assert.equal(result.services[1].change, 'unknown')
  assert.deepEqual(f.mutations().map(args => args.at(-1)), ['api', 'api'])
})

test('edits made while a container starts take priority over redeploying the previous batch', async t => {
  const f = fixture(t)
  await f.deploy(['api', 'web'])
  f.write('api/code', 'new api')
  f.onUp = () => {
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
  assert.equal(status.label, '배포 필요')
  assert.deepEqual(deployTargets(status.services, [], status.lastDeployment).map(s => s.name), ['web'])
  assert.equal(status.preview, (await f.run()).preview)
})

test('explicit redeployment repeats only the latest batch, even after reopening, and prioritizes fresh edits', async t => {
  const f = fixture(t)
  await f.deploy(['api', 'web'])
  f.write('api/code', 'changed')
  await f.deploy()
  f.restart()
  const current = await f.run()
  assert.deepEqual(current.lastDeployment, ['api'])
  f.events.length = 0
  await f.run('deploy', { preview: current.preview })
  assert.deepEqual(f.mutations(), [])
  const again = await f.run('deploy', { preview: current.preview, redeploy: true })
  assert.deepEqual(f.mutations().map(args => args.at(-1)), ['api', 'api'])
  assert.ok(f.mutations()[1].includes('--force-recreate'))
  assert.ok(f.mutations()[1].includes('--no-deps'))
  assert.notEqual(again.preview, current.preview)
  f.write('web/code', 'next')
  const stale = await f.run('deploy', { preview: again.preview, redeploy: true })
  assert.match(stale.notice, /중단/)
  assert.equal(f.mutations().length, 2)
  assert.deepEqual(deployTargets(stale.services, [], stale.lastDeployment).map(s => s.name), ['web'])
})

test('legacy build records do not implicitly select all services for a forced restart', async t => {
  const f = fixture(t)
  await f.deploy(['api', 'web'])
  const legacy = JSON.parse(f.saved())
  delete legacy.lastDeployment
  writeFileSync(join(f.data, 'dev', readdirSync(join(f.data, 'dev'))[0]), JSON.stringify(legacy))
  f.restart()
  f.events.length = 0
  const status = await f.run()
  assert.equal(status.lastDeployment, undefined)
  await f.run('deploy', { preview: status.preview, redeploy: true })
  assert.deepEqual(f.mutations(), [])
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
  const done = await f.deploy(['api'])
  assert.match(render(done), /빌드 및 기동 · api.*유지 · web, db, legacy.*class="primary-button">재배포<\/button>/s)
  assert.deepEqual(deployTargets(done.services, ['web'], done.lastDeployment).map(s => s.name), ['web'])
  for (const health of ['starting', 'unhealthy', 'healthy']) {
    f.live.api.health = health
    const html = render(await f.run())
    assert.equal(html.includes('재배포'), health === 'healthy')
  }
  f.live.api.health = ''
  assert.match(render(await f.run()), /재배포/)
  f.fail = 'build'
  const failed = await f.run('deploy', { preview: done.preview, redeploy: true })
  assert.equal(failed.label, '배포 실패')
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
  assert.match(first, /첫 빌드에 포함/)
  assert.match(first, /변경된 서비스 모두 빌드에 포함/)
  assert.match(first, /class="primary-button">배포 실행 \(0\)/)
  assert.match(first, /유지 · api, web, db, legacy/)
  await f.deploy(['api', 'web'])
  f.write('api/code', 'edit')
  f.live.web.health = 'unhealthy'
  const status = await f.run()
  const changed = render(status)
  assert.match(changed, /빌드 및 기동 · api/)
  assert.match(changed, /유지 · web, db, legacy/)
  f.plan.status = 'draft'
  const warning = renderToStaticMarkup(createElement(DevPanel, {
    status, plan: f.plan, busy: false, requestFix: assert.fail, run: assert.fail,
    testWarnings: [{ id: 'flow', label: '통합 · 생략 · 전체 흐름' }, { id: 'title', label: '단위 · 실패 · 제목' }],
  }))
  assert.match(warning, /통과하지 않은 테스트 2건.*생략 · 전체 흐름.*실패 · 제목.*class="primary-button">배포 실행 \(1\)/s)
  assert.doesNotMatch(warning, /확정/)
  assert.doesNotMatch(changed, /배포 전 확인 필요/)
  assert.match(changed, /수정 요청/)
  assert.match(changed, /로그인/)
  assert.doesNotMatch(render({ ...status, revision: 0 }), /배포 실행/)
})

test('a plan change between build and up keeps existing services running', async t => {
  const f = fixture(t)
  const current = await f.run()
  let checked = 0
  const result = await f.manager.run(f.plan, { taskId: f.plan.taskId, planId: f.plan.id, revision: 1,
    action: 'deploy', initial: ['api'], preview: current.preview }, async () => {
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
    initial: ['api', 'web'], preview: (await f.run()).preview,
  }, confirm)
  return { f, send, checks, work }
}

test('Dev asks once per deployment, keeps skipped and missing results, and changes nothing on cancel', async t => {
  const { f, send, checks, work } = devRequest(t)
  f.plan.status = 'draft'
  checks[0].status = 'stale'
  checks[1].status = 'skipped'
  checks[2].planTaskId = 'other'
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
  assert.deepEqual(f.mutations().map(args => args[5]), ['build', 'up', 'build', 'up'])
  const manual = await f.run('manual', { preview: deployed.preview, scenario: 0, checked: true })
  assert.equal(manual.checks[0], true)
  assert.equal(f.plan.status, 'draft')
  assert.deepEqual(work, before)
  f.write('api/code', 'update')
  await send(async () => { prompts++; return false })
  assert.equal(prompts, 2)
  assert.equal(f.mutations().length, 4)
})

test('Dev blocks unfinished tasks and needs no prompt for passing tests', async t => {
  const { f, send, checks } = devRequest(t)
  checks[1].status = 'failed'
  f.plan.phases[0].status = 'pending'
  await assert.rejects(send(assert.fail), /작업 완료 대기/)
  f.plan.phases[0].status = 'completed'
  assert.deepEqual(f.mutations(), [])
  checks[1].status = 'passed'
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
  const deployed = await send(async () => true)
  assert.deepEqual(f.mutations().map(args => args.at(-1)), ['api', 'api', 'web', 'web'])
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
  f.onBuild = () => { checks[1].last = { seq: 55 } }
  const result = await send(async (_, issues) => {
    assert.deepEqual(issues, ['통합 · 실패 · 조회'])
    return true
  })
  assert.match(result.services[0].failure, /테스트 결과가 바뀌/)
  assert.deepEqual(f.mutations().map(args => args[5]), ['build'])
})
