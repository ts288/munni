const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } = require('node:fs')
const { hostname, tmpdir } = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { Screen } = require('../dist/runtime/runtime/screen')
const { Screens } = require('../dist/runtime/main/screens')
const { terminalLinks } = require('../dist/runtime/main/terminal-links')

const osc = (href, label) => '\x1b]8;;' + href + '\x07' + label + '\x1b]8;;\x07'

test('OSC 8 links follow their cells across split writes, wide text, scrollback and replacement', t => {
  const screen = new Screen()
  t.after(() => screen.dispose())
  screen.resize(32, 3, 8, 20)
  const a = 'https://example.org/one'
  const b = 'https://example.org/two'
  screen.write('한글 \x1b]8;id=1;https://example')
  screen.write('.org/one\x1b\\첫 링크\x1b]8;;\x1b\\' + osc(b, 'Docs') + '.')
  const links = () => screen.frame().lines.flat().filter(run => run.href)
  assert.equal(links().filter(run => run.href === a).map(run => run.text).join(''), '첫 링크')
  assert.equal(links().find(run => run.href === b).text, 'Docs')
  screen.write('\r\n2\r\n3\r\n4')
  assert.equal(links().length, 0)
  screen.wheel(-1, 0, 0, 1)
  assert.equal(links()[0].href, a)
  screen.wheel(1, 0, 0, 1)
  screen.write('\x1b[2J\x1b[H' + osc(b, 'Docs') + '\rDocs')
  assert.equal(links().length, 0)
})

test('plain links span colors and soft wraps without changing text, grid widths or hard line breaks', t => {
  const screen = new Screen()
  t.after(() => screen.dispose())
  screen.resize(22, 9, 8, 20)
  const url = 'https://example.org/한글_(one)?a=1&b=2#top'
  screen.write('링크 (' + url.replace('example', '\x1b[31mexample\x1b[0m') + ').\r\n')
  screen.write('http://localhost:3000/\r\nnext\r\n<https://a.test> src/문서.ts:5:2')
  const frame = screen.frame()
  const grid = () => frame.lines.map(row => [row.map(run => run.text).join(''), row.reduce((n, run) => n + run.width, 0)])
  const before = grid()
  const targets = terminalLinks(frame)
  assert.deepEqual(grid(), before)
  assert.deepEqual([...targets.keys()], [url, 'http://localhost:3000/', 'https://a.test', 'src/문서.ts:5:2'])
  assert.equal(targets.get(url).url, new URL(url).href)
  assert.equal(frame.lines.flat().filter(r => r.href === url).map(r => r.text).join(''), url)
  assert.equal(targets.get('src/문서.ts:5:2').file, 'src/문서.ts')
})

test('both the label and destination of a printed Markdown link open its target', t => {
  const screen = new Screen()
  t.after(() => screen.dispose())
  screen.resize(32, 5, 8, 20)
  const url = 'https://example.org/docs_(test)'
  const path = 'src/ui/App.tsx#L4'
  screen.write('[문서 보기](' + url + ')와 [App.tsx](' + path + ')')
  const frame = screen.frame()
  const links = terminalLinks(frame)
  assert.deepEqual([...links.keys()], [url, path])
  const textFor = href => frame.lines.flat().filter(run => run.href === href).map(run => run.text).join('')
  assert.equal(textFor(url), '문서 보기' + url)
  assert.equal(textFor(path), 'App.tsx' + path)
})

test('Codex screenshot links accept this computer’s hostname and reject other machines', t => {
  const screen = new Screen()
  t.after(() => screen.dispose())
  screen.resize(39, 5, 8, 20)
  const host = hostname().toUpperCase()
  const file = '/tmp/heading%20980.png'
  const local = 'file://' + host + file
  const foreign = 'file://other.' + host + file
  const label = '변경된 화면 보기'
  screen.write('\x1b[4;34m' + osc(local, label) + '\r\n' + osc(foreign, label) + '\x1b[0m')
  const frame = screen.frame()
  const links = terminalLinks(frame)
  assert.deepEqual(links.get(local), { file: '/tmp/heading 980.png' })
  assert.equal(frame.lines[0].filter(run => run.href === local).map(run => run.text).join(''), label)
  assert.equal(links.has(foreign), false)
  assert.equal(frame.lines[1].some(run => run.href), false)
})

test('the desktop only opens current, supported targets from the requested terminal', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'munni-links-')))
  const file = join(dir, '문 서.md')
  writeFileSync(file, 'text')
  writeFileSync(join(dir, 'run.sh'), 'exit', { mode: 0o755 })
  symlinkSync(join(dir, 'run.sh'), join(dir, 'doc.md'))
  writeFileSync(join(dir, 'README.md'), 'read')
  const url = pathToFileURL(file).href + '#L12'
  const invalid = ['javascript:alert(1)', 'data:text/html,hello', 'file://remote/a.md', 'file:///bad%00path.md',
    'vscode://command/test', 'https://name:password@example.org/', 'file:///tmp/open.command']
  const screens = new Screens({ request: async (method, params) => {
    if (method === 'session.list') return [{ id: 'a', agentCwd: dir, initialCwd: '/' }]
    if (method === 'session.attach') return { sequence: 0, rows: 16, cols: 56, history: params.sessionId !== 'a' ? '' :
      [osc(url, 'Doc'), 'README.md#L2 run.sh doc.md', ...invalid.map(ref => osc(ref, 'https://fake.test'))].join('\r\n') }
  } }, () => {})
  t.after(() => { screens.clear(); rmSync(dir, { recursive: true, force: true }) })
  await screens.attach('a')
  await screens.attach('b')
  screens.frame('b')
  const { lines } = screens.frame('a')
  assert.deepEqual(lines.flat().filter(run => run.href).map(run => run.href), [url, 'README.md#L2', 'run.sh', 'doc.md'])
  assert.deepEqual(await screens.link('a', url), { file })
  assert.deepEqual(await screens.link('a', 'README.md#L2'), { file: join(dir, 'README.md') })
  for (const ref of ['run.sh', 'doc.md']) await assert.rejects(screens.link('a', ref), /non-executable/)
  for (const ref of [...invalid, 'https://fake.test', 'https://not-on-screen.test']) {
    await assert.rejects(screens.link('a', ref), /no longer visible/)
  }
  await assert.rejects(screens.link('b', url), /no longer visible/)
  screens.output({ sessionId: 'a', sequence: 1, data: '\x1b[2J' })
  screens.frame('a')
  await assert.rejects(screens.link('a', url), /no longer visible/)
})
