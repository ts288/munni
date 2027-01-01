const test = require('node:test')
const assert = require('node:assert/strict')
const { CodexSwitch } = require('../dist/runtime/server/codex-resume')

const begin = '\x1b[200~'
const end = '\x1b[201~'
const empty = () => ({ lines: [] })

test('pasted newlines never submit a Codex switch, including across split markers', () => {
  const paste = begin + '예시\r/new\n/resume id\r\n/fork\n/clear\n설명' + end
  for (const chunks of [[paste], [...paste], [begin, paste.slice(begin.length, -end.length), end]]) {
    const commands = new CodexSwitch()
    for (const chunk of chunks) {
      assert.equal(commands.input(chunk, () => assert.fail('paste is not a submission')), false)
    }
    assert.equal(commands.input('\r', empty), false)
    assert.equal(commands.input('/new\r', empty), true)
  }
})

test('a real Enter still detects a pasted command and a command completed in the terminal', () => {
  for (const command of ['/resume id', '/new', '/fork', '/clear']) {
    const commands = new CodexSwitch()
    assert.equal(commands.input(begin + command + end, empty), false)
    assert.equal(commands.input('\r', empty), true)
    assert.equal(new CodexSwitch().input(begin + command + end + '\r', empty), true)
  }
  const composer = () => ({ lines: [[{ text: '› /resume' }]] })
  assert.equal(new CodexSwitch().input('/res\t\r', composer), true)
})
