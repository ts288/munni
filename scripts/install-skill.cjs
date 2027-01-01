const { execFileSync } = require('node:child_process')
const { lstatSync, readlinkSync, realpathSync, unlinkSync } = require('node:fs')
const { homedir } = require('node:os')
const { join, resolve } = require('node:path')

// Older releases linked this checkout into every Codex session. Never remove a
// user-owned directory or a registration from another installation.
function removeLegacyLink() {
  const directory = join(homedir(), '.agents', 'skills')
  const target = join(directory, 'munni-terminal')
  const stat = lstatSync(target, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isSymbolicLink() ||
      resolve(directory, readlinkSync(target)) !== realpathSync(join(__dirname, '../skills/munni-terminal'))) {
    console.warn('Unrelated global skill left in place at ' + target)
    return
  }
  unlinkSync(target)
  console.log('Removed legacy global link at ' + target)
}

try {
  execFileSync(process.execPath, [join(__dirname, 'agent-hooks.cjs'), 'install', 'codex'], { stdio: 'inherit' })
  removeLegacyLink()
  console.log('Open Codex in Munni to load its session skills.')
} catch (error) {
  console.error('Could not finish Munni skill setup.', error.message)
  process.exitCode = 1
}
