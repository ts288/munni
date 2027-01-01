const { accessSync, constants, lstatSync, readFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { dirname, join } = require('node:path')
const { source, hookBin: bin } = require('./cli-paths.cjs')
const { writeJson } = require('../dist/runtime/runtime/json-file')

const configs = {
  codex: join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'hooks.json'),
  claude: join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'),
}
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
  const events = ['SessionStart', 'PermissionRequest', 'Stop', 'Interrupt']
  if (name === 'claude') events.push('UserPromptSubmit', 'PreToolUse', 'StopFailure')
  // Outside Munni the shell exits before starting Node or reading any input.
  const quotedBin = "'" + bin.replaceAll("'", "'\\''") + "'"
  const local = '[ -n "$MUNNI_SESSION_ID" ] && [ -n "$MUNNI_PANE_ID" ]'
  const invoke = '; then exec ' + quotedBin + ' pane hook ' + name + '; fi'
  const legacy = 'if ' + local + invoke
  const command = name === 'codex' ? 'if [ -n "$MUNNI_CODEX_GROUP" ] || { ' + local + '; }' + invoke : legacy
  const matches = hook => hook?.type === 'command' && (hook.command === command || hook.command === legacy)
  const enabled = []
  let changed = false
  // Previous Codex installations included a submit hook. Retire just this
  // checkout's exact command, even in a mixed group of user hooks.
  for (const event of name === 'codex' ? [...events, 'UserPromptSubmit'] : events) {
    const retired = !events.includes(event)
    const value = config.hooks?.[event]
    const groups = value === undefined ? [] : value
    if (!Array.isArray(groups) || groups.some(g => !Array.isArray(g?.hooks))) {
      throw new Error('Unexpected ' + event + ' configuration in ' + file)
    }
    if (action === 'install' && !retired && name === 'codex') {
      for (const group of groups) {
        const hadCurrent = group.hooks.some(hook => hook?.type === 'command' && hook.command === command)
        group.hooks = group.hooks.filter(hook => {
          if (!matches(hook) || hook.command !== legacy) return true
          changed = true
          if (hadCurrent) return false
          hook.command = command
          return true
        })
      }
    }
    const present = groups.some(group => group.hooks.some(matches))
    if (action === 'install' && !retired && !present) {
      config.hooks ??= {}
      const match = event === 'PreToolUse' ? { matcher: '^AskUserQuestion$' } : {}
      groups.push({ ...match, hooks: [{ type: 'command', command, timeout: 5 }] })
      config.hooks[event] = groups
      changed = true
    } else if ((action === 'remove' || (action === 'install' && retired)) && present) {
      config.hooks[event] = groups.filter(group => {
        if (!group.hooks.some(matches)) return true
        group.hooks = group.hooks.filter(hook => !matches(hook))
        return group.hooks.length > 0
      })
      if (!config.hooks[event].length) delete config.hooks[event]
      if (!Object.keys(config.hooks).length) delete config.hooks
      changed = true
    }
    if (retired && action === 'check' && present) console.warn('Legacy Codex submit hook. Run npm run hooks:install -- codex to update.')
    if (!retired && (action === 'install' || (action === 'check' && present))) enabled.push(event)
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
    accessSync(join(dirname(source), '../dist/runtime/cli/index.js'), constants.R_OK)
  }
  // Validate both configuration files before changing either of them.
  const updates = (provider ? [provider] : Object.keys(configs)).map(prepare)
  for (const apply of updates) apply()
  if (action === 'install' && provider !== 'claude') console.log('Review the Munni hook commands in Codex /hooks before resuming.')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
