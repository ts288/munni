const test = require('node:test')
const assert = require('node:assert/strict')
require('./helpers/register-renderer.cjs')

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
