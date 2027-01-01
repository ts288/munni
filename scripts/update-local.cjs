const { execFileSync } = require('node:child_process')
const { accessSync, constants, existsSync, lstatSync, mkdtempSync, readdirSync, renameSync, rmSync } = require('node:fs')
const { join } = require('node:path')

async function checkStopped() {
  // The packaged app and its detached terminal server use the same executable.
  const running = new Error('Quit Munni and stop its server first. Stopping the server ends all sessions.')
  const processes = execFileSync('/bin/ps', ['-axww', '-o', 'comm='], { encoding: 'utf8' })
  if (processes.split('\n').some(path => path.endsWith('/Munni.app/Contents/MacOS/Munni'))) throw running
  // A development server can own the socket even when no packaged app is open.
  // On the first build the runtime helpers are available only at the second check.
  if (!existsSync(join(__dirname, '../dist/runtime/runtime/paths.js'))) return
  const { connectSocket, isMissingSocket, runtimePaths } = require('../dist/runtime/runtime/paths')
  const socket = await connectSocket(runtimePaths().socket).catch(error => {
    if (!isMissingSocket(error)) throw error
  })
  if (!socket) return
  socket.destroy()
  throw running
}

function checkBundle(app) {
  if (!lstatSync(app).isDirectory()) throw new Error('Expected a Munni app directory at ' + app)
  const id = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-',
    join(app, 'Contents/Info.plist')], { encoding: 'utf8' }).trim()
  if (id !== 'app.munni.terminal') throw new Error('Unexpected bundle at ' + app)
  accessSync(join(app, 'Contents/Resources/app/bin/munni'), constants.X_OK)
}

async function packageApp(outDir) {
  execFileSync('npm', ['run', 'build'], { stdio: 'inherit' })
  const { api } = require('@electron-forge/core')
  await api.package({ outDir, interactive: true })
  const builds = readdirSync(outDir).filter(dir => dir.startsWith('Munni-darwin-'))
  if (builds.length !== 1) throw new Error('Expected one packaged Munni build')
  const app = join(outDir, builds[0], 'Munni.app')
  checkBundle(app)
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' })
  return app
}

async function updateLocal({
  applications = '/Applications', build = packageApp, stopped = checkStopped,
  open = app => execFileSync('/usr/bin/open', [app]),
} = {}) {
  if (process.platform !== 'darwin') throw new Error('Local updates require macOS.')
  const app = join(applications, 'Munni.app')
  await stopped()
  // Stage on the destination volume. Never package over a checkout's out/ app.
  const stage = mkdtempSync(join(applications, '.munni-update-'))
  const previous = join(stage, 'previous')
  try {
    const next = await build(stage)
    await stopped()
    if (lstatSync(app, { throwIfNoEntry: false })) {
      checkBundle(app)
      renameSync(app, previous)
    }
    renameSync(next, app)
  } finally {
    if (existsSync(previous) && !existsSync(app)) renameSync(previous, app)
    rmSync(stage, { recursive: true, force: true })
  }
  open(app)
}

if (require.main === module) {
  updateLocal().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}

module.exports = { updateLocal }
