const { chmodSync, existsSync, statSync } = require('node:fs')
const { dirname, join } = require('node:path')

// node-pty 1.1.0's macOS prebuild includes a spawn helper without its execute bit.
if (process.platform === 'darwin') {
  const root = dirname(require.resolve('node-pty/package.json'))
  for (const directory of ['build/Release', 'build/Debug', `prebuilds/darwin-${process.arch}`]) {
    const helper = join(root, directory, 'spawn-helper')
    if (existsSync(helper)) chmodSync(helper, statSync(helper).mode | 0o100)
  }
}
