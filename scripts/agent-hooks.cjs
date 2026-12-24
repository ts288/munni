const { accessSync, constants, lstatSync, readFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { join } = require('node:path')
const { writeJson } = require('../dist/runtime/runtime/json-file')

const configs = {
  codex: join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'hooks.json'),
  claude: join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'),
}
const bin = join(__dirname, '../bin/munni')
const [action, provider] = process.argv.slice(2)
const object = value => value && typeof value === 'object' && !Array.isArray(value)

function prepare(name) {
  const file = configs[name]
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && !stat.isFile()) throw new Error('Expected a regular file at ' + file)
  const raw = stat ? readFileSync(file, 'utf8') : undefined
  let config
  try { config = JSON.parse(raw ?? '{}') }
  catch { throw new Error('Invalid JSON in ' + file) }
  if (!object(config) || ('hooks' in config && !object(config.hooks))) throw new Error('Invalid config in ' + file)
  const events = ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Stop', 'Interrupt']
  if (name === 'claude') events.push('PreToolUse', 'StopFailure')
  // Outside Munni the shell exits before starting Node or reading any input.
  const quotedBin = "'" + bin.replaceAll("'", "'\\''") + "'"
  const command = 'if [ -n "$MUNNI_SESSION_ID" ] && [ -n "$MUNNI_PANE_ID" ]; then exec ' + quotedBin + ' pane hook ' + name + '; fi'
  const matches = hook => hook?.type === 'command' && hook.command === command
  const enabled = []
  let changed = false
  for (const event of events) {
    const value = config.hooks?.[event]
    const groups = value === undefined ? [] : value
    if (!Array.isArray(groups) || groups.some(g => !Array.isArray(g?.hooks))) {
      throw new Error('Unexpected ' + event + ' configuration in ' + file)
    }
    const present = groups.some(group => group.hooks.some(matches))
    if (action === 'install' && !present) {
      config.hooks ??= {}
      const match = event === 'PreToolUse' ? { matcher: '^AskUserQuestion$' } : {}
      groups.push({ ...match, hooks: [{ type: 'command', command, timeout: 5 }] })
      config.hooks[event] = groups
      changed = true
    } else if (action === 'remove' && present) {
      config.hooks[event] = groups.filter(group => {
        if (!group.hooks.some(matches)) return true
        group.hooks = group.hooks.filter(hook => !matches(hook))
        return group.hooks.length > 0
      })
      if (!config.hooks[event].length) delete config.hooks[event]
      if (!Object.keys(config.hooks).length) delete config.hooks
      changed = true
    }
    if (action === 'install' || (action === 'check' && present)) enabled.push(event)
  }
  return () => {
    if (changed) {
      const latest = lstatSync(file, { throwIfNoEntry: false })
      if (latest && !latest.isFile() || (latest ? readFileSync(file, 'utf8') : undefined) !== raw) {
        throw new Error('Settings changed while reading ' + file + '. Try again.')
      }
      writeJson(file, config)
    }
    console.log(name, enabled.length + '/' + events.length, enabled.join(', ') || 'absent', file)
  }
}

try {
  if (!['install', 'remove', 'check'].includes(action) || process.argv.length > 4 ||
      (provider !== undefined && !Object.hasOwn(configs, provider))) {
    throw new Error('Usage: npm run hooks:install|hooks:remove|hooks:check [-- codex|claude]')
  }
  if (action === 'install') {
    accessSync(bin, constants.X_OK)
    accessSync(join(__dirname, '../dist/runtime/cli/index.js'), constants.R_OK)
  }
  // Validate both configuration files before changing either of them.
  const updates = (provider ? [provider] : Object.keys(configs)).map(prepare)
  for (const apply of updates) apply()
  if (action === 'install' && provider !== 'claude') console.log('Review the Munni hook commands in Codex /hooks before resuming.')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
