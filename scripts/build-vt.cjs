const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { existsSync, mkdirSync, readFileSync, renameSync } = require('node:fs')
const { dirname, join, resolve } = require('node:path')

const version = '1.1.0'
const sha256 = 'b5f38b438b152a9814ecb17b97b8303e61a56533613034f4486af4395def236a'
const cache = resolve('node_modules/.cache/munni')
const nodeInclude = process.env.NODE_INCLUDE_DIR || resolve(dirname(process.execPath), '../include/node')
const common = ['-std=c++17', '-O2', '-fPIC', '-I' + nodeInclude, '-I' + dirname(require.resolve('node-addon-api/package.json'))]
const flags = [...common, 'src/runtime/vt.cc', '-o', 'dist/runtime/runtime/vt.node']

if (process.platform === 'darwin') {
  const bundle = ['-bundle', '-undefined', 'dynamic_lookup']
  mkdirSync('dist/runtime/main', { recursive: true })
  execFileSync(process.env.CXX || 'c++', [...common, ...bundle, '-fobjc-arc', '-framework', 'AppKit',
    'src/main/quick-focus.mm', '-o', 'dist/runtime/main/quick-focus.node'], { stdio: 'inherit' })

  const archive = join(cache, `munni-libghostty-vt-${version}.zip`)
  const target = join(cache, version)
  const mac = join(target, 'ghostty-vt.xcframework/macos-arm64_x86_64')
  mkdirSync(target, { recursive: true })
  const valid = path => existsSync(path) && createHash('sha256').update(readFileSync(path)).digest('hex') === sha256
  if (!valid(archive)) {
    const url = `https://release.files.ghostty.org/libghostty-vt/${version}/ghostty-vt-${version}.xcframework.zip`
    const tmp = archive + '.' + process.pid
    execFileSync('curl', ['-fsSL', '--retry', '2', url, '-o', tmp], { stdio: 'inherit' })
    if (!valid(tmp)) throw new Error('libghostty-vt archive checksum mismatch')
    renameSync(tmp, archive)
  }
  execFileSync('unzip', ['-oq', archive, '*/macos-*/*', '-d', target])
  flags.push(...bundle, '-I' + join(mac, 'Headers'), join(mac, 'libghostty-vt.a'))
} else {
  const pkg = execFileSync('pkg-config', ['--cflags', '--libs', 'libghostty-vt >= 1.1.0'], { encoding: 'utf8' })
  flags.push('-shared', ...pkg.trim().split(/\s+/))
}
execFileSync(process.env.CXX || 'c++', flags, { stdio: 'inherit' })
