const { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { delimiter, join } = require('node:path')

const args = process.argv.slice(2)
const [mode, scope] = args
const sessionId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const panes = args.length === 1 && mode === '--codex-panes'
const agents = args.length === 2 && mode === '--codex-agents' && (scope === 'all' || sessionId.test(scope))
const all = args.length === 1 && mode === '--codex-all'
if (args.length && !panes && !agents && !all) {
  console.error('Usage: npm run cli:install [-- --codex-panes | -- --codex-agents <session-id|all> | -- --codex-all]')
  process.exit(2)
}

const bin = join(homedir(), '.local', 'bin')
const target = join(bin, 'munni')
const source = realpathSync(join(__dirname, '../bin/munni'))
const rulesDir = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'rules')

function installRules(filename, rules) {
  const file = join(rulesDir, filename)
  if (existsSync(file)) {
    if (readFileSync(file, 'utf8') !== rules) throw new Error('Different rules already exist at ' + file)
  } else {
    mkdirSync(rulesDir, { recursive: true, mode: 0o700 })
    writeFileSync(file, rules, { flag: 'wx', mode: 0o600 })
  }
  console.log('Codex rules installed at ' + file)
}

function agentRules(target) {
  const control = ['munni', 'session', ['send', 'key', 'read']]
  if (target !== 'all') control.push(target)
  const prefixes = [['munni', 'session', 'list'], ['munni', 'tab', 'create'], control]
  return prefixes.map(pattern =>
    `prefix_rule(pattern=${JSON.stringify(pattern)}, decision="allow")\n`
  ).join('')
}

try {
  accessSync(source, constants.X_OK)
  accessSync(join(__dirname, '../dist/runtime/cli/index.js'), constants.R_OK)
  if (existsSync(target)) {
    if (realpathSync(target) !== source) throw new Error('Another executable already exists at ' + target)
  } else {
    mkdirSync(bin, { recursive: true })
    symlinkSync(source, target)
  }
  console.log('Linked ' + target + ' to ' + source)
  if (!process.env.PATH?.split(delimiter).includes(bin)) {
    console.log('Add this to your shell startup file: export PATH="$HOME/.local/bin:$PATH"')
  }
  if (all) {
    console.warn('All Codex workspaces will be able to run every munni command without approval, including shell input, session termination and task deletion.')
    installRules('munni-all.rules', 'prefix_rule(pattern=["munni"], decision="allow")\n')
  } else if (panes || agents) {
    if (existsSync(join(rulesDir, 'munni-all.rules'))) {
      console.warn('munni-all.rules still grants access to every munni command. Remove that file to narrow access.')
    }
    installRules('munni-panes.rules', readFileSync(join(__dirname, 'munni-panes.rules'), 'utf8'))
    if (agents) {
      if (scope !== 'all' && existsSync(join(rulesDir, 'munni-agents-all.rules'))) {
        console.warn('munni-agents-all.rules still grants access to every session. Remove that file to narrow access.')
      }
      const target = scope === 'all' ? 'all existing and future sessions' : 'session ' + scope
      installRules('munni-agents-' + scope + '.rules', agentRules(scope))
      console.log('These rules allow Codex to read output and execute shell commands in ' + target + ' without approval.')
    }
  }
  if (mode) console.log('Restart Codex to load the rules. Previously installed grants remain active.')
} catch (error) {
  console.error('Installation incomplete. No existing file was replaced.', error.message)
  process.exitCode = 1
}
