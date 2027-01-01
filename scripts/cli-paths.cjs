const { lstatSync, readlinkSync } = require('node:fs')
const { homedir } = require('node:os')
const { join } = require('node:path')

const target = join(homedir(), '.local/bin/munni')
const installed = '/Applications/Munni.app/Contents/Resources/app/bin/munni'
// Only follow a user's explicit link to the fixed app. A checkout install
// must not silently adopt another command from PATH or another worktree.
const pinned = process.platform === 'darwin' &&
  lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(target) === installed
const source = pinned ? installed : join(__dirname, '../bin/munni')

module.exports = { target, source, hookBin: pinned ? target : source }
