const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs')

const source = 'src/server/terminate-pty.c'
// Incremental builds may still contain the old Codex launcher.
rmSync('dist/runtime/server/zsh/.zshenv', { force: true })
rmSync('dist/runtime/main/vt.node', { force: true })
mkdirSync('dist/runtime/server', { recursive: true })
execFileSync('cc', ['-O2', source, '-o', 'dist/runtime/server/terminate-pty'], { stdio: 'inherit' })

// Remove obsolete compiler output when a source moves. Include relative paths
// and nested runtime modules in the server build ID.
const hash = createHash('sha256').update(readFileSync(source)).update(readFileSync('src/runtime/vt.cc'))
for (const launcher of ['bin/codex', 'bin/zsh/.zshenv']) hash.update(readFileSync(launcher))
for (const dir of ['server', 'shared', 'runtime', 'main', 'preload', 'cli']) {
  const root = 'dist/runtime/' + dir
  if (!existsSync(root)) continue
  for (const file of readdirSync(root, { recursive: true }).sort()) {
    if (!file.endsWith('.js')) continue
    const path = root + '/' + file
    if (!existsSync('src/' + dir + '/' + file.slice(0, -3) + '.ts')) rmSync(path)
    else if (['server', 'shared', 'runtime'].includes(dir)) hash.update(dir + '/' + file).update(readFileSync(path))
  }
}
writeFileSync('dist/runtime/build-version.json', JSON.stringify(hash.digest('hex').slice(0, 12)))
