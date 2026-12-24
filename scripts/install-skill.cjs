const { mkdirSync, realpathSync, symlinkSync } = require('node:fs')
const { homedir } = require('node:os')
const { join } = require('node:path')

const source = realpathSync(join(__dirname, '../skills/munni-terminal'))
const directory = join(homedir(), '.agents', 'skills')
const target = join(directory, 'munni-terminal')
try {
  mkdirSync(directory, { recursive: true })
  try {
    symlinkSync(source, target, 'dir')
  } catch (error) {
    if (error.code !== 'EEXIST' || realpathSync(target) !== source) throw error
  }
  console.log('Registered munni-terminal at ' + target + '. Restart Codex and check /skills.')
} catch (error) {
  console.error('Could not register munni-terminal. No existing skill was replaced.', error.message)
  process.exitCode = 1
}
