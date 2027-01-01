// Run with Electron. All session data, commits and pushes stay in this private fixture.
const assert = require('node:assert/strict')
const { execFile, execFileSync } = require('node:child_process')
const { once } = require('node:events')
const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { Readable } = require('node:stream')
const { setTimeout: delay } = require('node:timers/promises')
const { promisify } = require('node:util')
const { app, dialog } = require('electron')
const { request } = require('../dist/runtime/cli/common')
const { sessionStart } = require('../dist/runtime/cli/resume')
const { createTerminalServer } = require('../dist/runtime/server/service')
const { SessionManager } = require('../dist/runtime/server/session-manager')
const { runtimePaths } = require('../dist/runtime/runtime/paths')

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'munni-board-')))
const cwd = join(dir, 'editor')
const remote = join(dir, 'test.git')
mkdirSync(cwd)
Object.assign(process.env, { MUNNI_RUNTIME_DIR: dir, HOME: dir, CODEX_HOME: dir, SHELL: '/bin/sh' })
for (const key of Object.keys(process.env))
  if (key.startsWith('GIT_') || ['CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID'].includes(key)) delete process.env[key]
app.setPath('userData', dir)
app.setPath('sessionData', dir)
// Do not deliver test notifications to the user's desktop.
require('../dist/runtime/main/notifications').TerminalNotifications.prototype.receive = () => {}
const service = createTerminalServer(dir)
service.server.listen(runtimePaths().socket)
dialog.showMessageBoxSync = (...args) => args.at(-1).cancelId
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()

async function test() {
  const created = once(app, 'browser-window-created')
  require('../dist/runtime/main/index')
  const [, win] = await created
  const web = win.webContents
  await once(web, 'did-finish-load')
  const read = code =>
    web.executeJavaScript(code).catch(e => {
      throw new Error(code, { cause: e })
    })
  const el = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const click = async selector => {
    await until('!!' + el(selector))
    await read(el(selector) + '.click()')
  }
  async function until(condition) {
    for (let i = 0; i < 160; i++) {
      if (await read(condition)) return
      await delay(35)
    }
    throw Error('Timeout ' + condition + ' ' + (await read('document.body.innerText.slice(-850)')))
  }
  async function capture(name) {
    if (!process.env.MUNNI_SCREENSHOTS) return
    await delay(200)
    const image = await web.capturePage()
    writeFileSync(
      join(process.env.MUNNI_SCREENSHOTS, name + '.png'),
      image.resize({ width: win.getContentSize()[0] }).toPNG()
    )
  }
  await until('!!document.querySelector(".workspace-empty .primary-button:enabled")')
  git('init', '-qb', 'main')
  git('config', 'user.name', 'Editor')
  git('config', 'user.email', 'test@example.invalid')
  git('init', '-q', '--bare', remote)
  git('remote', 'add', 'origin', remote)
  writeFileSync(join(cwd, 'editor.ts'), 'base')
  git('add', '.')
  git('commit', '-qm', 'base')
  git('push', '-qu', 'origin', 'main')
  let provider = 'codex'
  const pty = require('node-pty')
  const spawn = pty.spawn
  pty.spawn = (...args) => {
    const terminal = spawn(...args)
    Object.defineProperty(terminal, 'process', { get: () => provider })
    return terminal
  }
  const pane = await request('tab.create', { cwd })
  pty.spawn = spawn
  await until('!!document.querySelector(".terminal-pane.is-active")')
  const { tabId, sessionId, paneId } = pane
  process.env.MUNNI_SESSION_ID = sessionId
  process.env.MUNNI_PANE_ID = paneId
  const board = () => request('requests.show', { tabId })
  assert.equal((await board()).enabled, true)
  // Drive both providers' real hook parsers and CLI against a simulated foreground agent.
  const hook = (hook_event_name, extra = {}) =>
    sessionStart(
      provider,
      Readable.from([
        JSON.stringify({
          hook_event_name,
          session_id: provider + '-preview',
          ...extra,
        }),
      ])
    )
  const history = require('../dist/runtime/server/chat-history')
  const turns = []
  history.readHistory = async () => history.projectTurns(turns)
  SessionManager.prototype.codexWorking = () => provider === 'codex'
  const begin = async (title, destination) => {
    if (provider === 'codex') {
      turns.unshift({ id: 'turn-' + turns.length, status: 'inProgress', startedAt: Math.floor(Date.now() / 1000),
        items: [{ id: 'q', type: 'userMessage', content: [{ type: 'text', text: title }] }] })
      const { revision } = await request('requests.list', { link: pane })
      return (await request('requests.start', { link: pane, revision, title, kind: 'change', ...destination })).id
    }
    const reply = await hook('UserPromptSubmit', { prompt: title })
    const context = reply.hookSpecificOutput.additionalContext
    assert.match(context, /munni commit register --request/)
    const ticket = context.match(/munni request list ([a-f0-9-]+)/)[1]
    const { revision } = await request('requests.list', { link: pane, ticket })
    return (await request('requests.start', { link: pane, ticket, revision, title, kind: 'change', ...destination })).id
  }
  const finish = async (id, status, summary) => {
    await request('requests.update', { id, link: pane, status, summary, test: 'passed' })
    await hook('Stop', { turn_id: provider === 'codex' ? turns[0].id : undefined })
    for (let i = 0; i < 80; i++) {
      if ((await board()).items.some(item => item.turns.some(turn => turn.id === id && turn.git))) return
      await delay(20)
    }
    throw Error('No Git observation')
  }
  const register = async (id, sha) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [join(__dirname, '../dist/runtime/cli/index.js'), 'commit', 'register', '--request', id, '--sha', sha, '--json'],
      { cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }
    )
    assert.equal(JSON.parse(stdout).sha, sha)
  }
  const commit = title => {
    writeFileSync(join(cwd, 'editor.ts'), title)
    git('commit', '-qam', title)
    return git('rev-parse', 'HEAD')
  }
  assert.match((await hook('SessionStart', { source: 'startup', cwd })).hookSpecificOutput.additionalContext, /munni commit register --request/)
  const first = await begin('체크박스와 토글 상태 저장', { newGroup: '노트 편집기' })
  const item = (await board()).items[0]
  const sha = commit('[FEAT] 체크 상태와 계정별 열림 상태 분리')
  await register(first, sha)
  await finish(first, 'completed', '계정별로 토글 상태를 저장했어요.')
  const second = await begin('인용 테스트에서 빈 문단 처리 보완', { itemId: item.id })
  const next = commit('[FIX] 인용문 안의 빈 문단 처리 수정')
  await register(second, next)
  await register(second, next)
  await finish(second, 'completed', '빈 문단의 인용 표시를 유지하고 회귀 테스트를 추가했어요.')
  assert.equal((await board()).commitLinks.length, 2)
  provider = 'claude'
  await hook('SessionStart', { source: 'startup', cwd })
  const titles = [
    '선택 영역 링크 복사',
    '목록 들여쓰기',
    '에디터 단축키 설정',
    '다크 모드 대비 개선',
    '자동 저장 주기 변경',
    '제목 수정 API 분리',
    '여러 줄 붙여넣기',
    '모바일 편집기 레이아웃',
    '입력기 한글 조합 처리',
    '편집기 계획 등록 및 대조',
    '편집기 통합본 실행 및 창 확인',
  ]
  for (const [i, title] of titles.entries()) {
    const id = await begin(title, { groupId: item.groupId })
    if (!i) await register(id, commit('[FEAT] 선택 영역 링크 복사 기능 추가'))
    await finish(id, i === 10 ? 'review' : i === 9 ? 'interrupted' : 'completed', title + ' 작업을 검토했어요.')
  }
  commit('[FIX] 미연결 변경')
  await click('[title="Task tree"]')
  await until('document.querySelectorAll(".request-card").length===12')
  await until(el('.board-tabs button:last-child') + '?.textContent.includes("1")')
  win.setContentSize(1340, 820)
  await click('.request-card')
  await capture('issues')
  const key = keyCode => {
    web.sendInputEvent({ type: 'keyDown', keyCode })
    web.sendInputEvent({ type: 'keyUp', keyCode })
  }
  await read('document.querySelector(".request-card").focus()')
  key('Down')
  await until('document.activeElement?.textContent.includes("편집기 계획 등록")')
  key('Enter')
  await until('document.activeElement?.classList.contains("request-inspector")')
  key('Escape')
  await until('document.activeElement?.matches(".request-card[aria-pressed=true]")')
  await click('.topic-toggle')
  await read(
    '(()=>{const s=document.querySelector(".issue-search");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(s,"단축키");s.dispatchEvent(new Event("input",{bubbles:true}))})()'
  )
  await until('document.querySelectorAll(".request-card").length===1')
  const repositories = '.board-tabs button:last-child'
  await click(repositories)
  await until('document.querySelectorAll(".repo-commit-row").length===4')
  await click('.repo-tabs input')
  await until('document.querySelectorAll(".repo-commit-row").length===1')
  await click('.repo-tabs input')
  await capture('repositories')
  const origin = '[data-origin="' + next + '"]'
  const openOrigin = () => read('(()=>{const b=' + el(origin) + ';b.focus();b.click()})()')
  await openOrigin()
  await until(el('.target-turn') + '?.dataset.turn==="' + second + '"')
  await capture('turn')
  await click('.target-turn [data-link]')
  await until(el('.commit-focus') + '?.textContent.includes("' + next + '")')
  await click('.board-back')
  await until(el('.target-turn') + '?.dataset.turn==="' + second + '"')
  await click('.board-back')
  await until('document.activeElement?.dataset.origin==="' + next + '"')
  await click('.board-tabs button:first-child')
  await until(el('.issue-search') + '?.value==="단축키"')
  await click(repositories)
  await until('!!' + el(origin))
  win.setContentSize(760, 640)
  await openOrigin()
  await until('!!document.querySelector(".request-back") && !!document.querySelector(".target-turn")')
  await capture('narrow')
  await click('.target-turn [data-link]')
  await until('!!document.querySelector(".commit-focus")')
  await click('.request-back')
  await until('!!document.querySelector(".target-turn")')
  await read('document.querySelector(".request-inspector").focus()')
  key('Escape')
  await until('!!' + el(origin))
  win.setContentSize(1340, 820)
  git('push', '-q', 'origin', 'main')
  await until('!!document.querySelector(".repositories .request-actions button:last-child:enabled")')
  await click('.repositories .request-actions button:last-child')
  await until(
    '!document.querySelector(".repo-commit-row") && !document.querySelector(".repositories .request-actions button:disabled")'
  )
  await click('.repo-tabs button:nth-child(3)')
  await until('document.querySelectorAll(".repo-commit-row").length===3')
  await click('[data-sha="' + next + '"]')
  await until(el('.commit-focus') + '?.textContent.includes("대상에 포함됨")')
  await capture('history')
  // One row for both sides of the index. A failed remote refresh must
  // keep the files visible and must not report a synchronized target.
  writeFileSync(join(cwd, 'editor.ts'), 'draft')
  git('add', 'editor.ts')
  writeFileSync(join(cwd, 'editor.ts'), 'latest draft')
  await click('.repo-tabs button:first-child')
  await click('.repositories .request-actions button:first-child:enabled')
  await until('document.querySelectorAll(".git-file").length===1')
  await until(
    el('.git-file') + '?.innerText.includes("스테이징") && ' + el('.git-file') + '?.innerText.includes("작업 중")'
  )
  await capture('files')
  git('remote', 'set-url', 'origin', join(dir, 'missing.git'))
  await click('.repositories .request-actions button:last-child:enabled')
  await until(el('.git-target') + '?.innerText.includes("원격 확인 실패")')
  assert.equal(await read('document.querySelectorAll(".git-file").length'), 1)
  assert.ok(await read(el('.repo-counts') + '.innerText.includes("미푸시 —")'))
  git('remote', 'set-url', 'origin', remote)
  // Hold both tabs' first responses after the real Git reads. A later read
  // in a second clone with the same basename must win even after release.
  const { WorkspaceGit } = require('../dist/runtime/main/workspace-git')
  const original = WorkspaceGit.prototype.read
  const gates = new Map()
  WorkspaceGit.prototype.read = async function (id, ...args) {
    if (gates.has(id)) return original.call(this, id, ...args)
    const gate = Promise.withResolvers()
    gates.set(id, gate)
    const result = await original.call(this, id, ...args)
    await gate.promise
    return result
  }
  await click('.repositories .request-actions button:first-child:enabled')
  await until('!!document.querySelector(".repositories .request-actions button:disabled")')
  const other = join(dir, 'other', 'editor')
  mkdirSync(other, { recursive: true })
  git('clone', '-qb', 'main', remote, other)
  writeFileSync(join(other, 'second-only.ts'), 'new')
  const otherPane = await request('tab.create', { cwd: other })
  await request('tab.focus', { tabId: otherPane.tabId })
  await until('!document.querySelector(".board-tabs")')
  await click('[title="Task tree"]')
  await until('!!document.querySelector(".board-tabs")')
  await click(repositories)
  await until(el('.git-file') + '?.innerText.includes("second-only.ts")')
  assert.equal(gates.size, 2)
  gates.get(otherPane.tabId).resolve()
  gates.get(tabId).resolve()
  WorkspaceGit.prototype.read = original
  await delay(100)
  assert.ok(await read(el('.git-file') + '.innerText.includes("second-only.ts")'))
  assert.equal(await read('document.querySelector(".board-tabs button:first-child b").textContent'), '0')
  await request('tab.focus', { tabId })
  await until(
    '!document.querySelector(".git-file") || !document.querySelector(".git-file").innerText.includes("second-only.ts")'
  )
  if (!(await read('!!document.querySelector(".board-tabs")'))) await click('[title="Task tree"]')
  await until(el('.git-file') + '?.innerText.includes("editor.ts")')
  await click('.repo-tabs button:nth-child(3)')
  await until('!!' + el(origin))
  await openOrigin()
  await until(el('.target-turn') + '?.dataset.turn==="' + second + '"')
  assert.equal((await board()).commitLinks.length, 3)
  await request('requests.change', { action: 'record', tabId, enabled: false, revision: (await board()).revision })
  assert.equal(await hook('UserPromptSubmit', { prompt: '조사' }), undefined)
  await assert.rejects(register(second, next))
  await click(repositories)
  await until('!!' + el(origin))
  await openOrigin()
  await until('!!' + el('.target-turn'))
  await request('requests.change', {
    action: 'split',
    tabId,
    id: item.id,
    turnId: second,
    revision: (await board()).revision,
  })
  await until(el('.request-inspector h2') + '?.textContent.includes("빈 문단")')
  const moved = (await board()).items.find(row => row.turns.some(t => t.id === second))
  await request('requests.change', {
    action: 'merge',
    tabId,
    id: moved.id,
    target: item.id,
    revision: (await board()).revision,
  })
  await until(el('.request-inspector h2') + '?.textContent.includes("체크박스")')
  await request('requests.change', { action: 'remove', tabId, id: item.id, revision: (await board()).revision })
  await until('document.body.innerText.includes("원래 지시가 삭제")')
  assert.equal((await board()).commitLinks.length, 1)
  console.log(
    'OK · Codex + Claude hooks, CLI, 12 issues, cross-navigation, narrow window, local push and retained history'
  )
}
let done = false
async function finish(error) {
  if (done) return
  done = true
  if (error) console.error(error)
  service.shutdown()
  await delay(200)
  rmSync(dir, { recursive: true, force: true })
  app.exit(error ? 1 : 0)
}
setTimeout(() => finish(Error('Issue test timeout')), 60000).unref()
test().then(() => finish(), finish)
