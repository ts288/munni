import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import type { CodexStatus } from '../shared/desktop-api'

export const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')
export const allCommandsFile = 'munni-all.rules'
export const allCommandsRule = 'prefix_rule(pattern=["munni"], decision="allow")\n'

// Only an unmodified, regular Munni rule can be adopted or removed.
function matchesRule(file: string, rule: string) {
  if (!isAbsolute(file)) throw new Error('CODEX_HOME에 절대 경로를 지정해 주세요.')
  const directory = lstatSync(dirname(file), { throwIfNoEntry: false })
  if (directory && !directory.isDirectory()) throw new Error('Codex rules 디렉터리를 확인해 주세요. ' + dirname(file))
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isFile() || stat.size !== Buffer.byteLength(rule) || readFileSync(file, 'utf8') !== rule) {
    throw new Error('기존 규칙 파일을 변경하지 않았어요. 파일을 확인해 주세요. ' + file)
  }
  return true
}

export function installRule(file: string, rule: string) {
  if (matchesRule(file, rule)) return
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, rule, { flag: 'wx', mode: 0o600 })
}

function codexInstalled(home: string) {
  if (existsSync(home)) return true
  return process.env.PATH?.split(delimiter).some(dir => {
    if (!isAbsolute(dir)) return false
    try { accessSync(join(dir, 'codex'), constants.X_OK); return true }
    catch { return false }
  })
}

export class CodexIntegration {
  private readonly prompted: string
  private readonly file: string

  constructor(profile: string, private readonly confirm: () => boolean, private readonly home = codexHome) {
    this.prompted = join(profile, 'codex-integration.prompted')
    this.file = join(home, 'rules', allCommandsFile)
  }

  // This marker only suppresses the prompt. It never authorizes a new grant.
  private remember() {
    if (existsSync(this.prompted)) return
    mkdirSync(dirname(this.prompted), { recursive: true, mode: 0o700 })
    writeFileSync(this.prompted, '', { flag: 'wx', mode: 0o600 })
  }

  offerOnStartup() {
    if (existsSync(this.prompted) || !codexInstalled(this.home)) return
    // Respect existing CLI installs and user-managed files, including symlinks.
    if (lstatSync(this.file, { throwIfNoEntry: false })) return this.remember()
    this.setEnabled(true)
  }

  status(): CodexStatus {
    try { return { enabled: matchesRule(this.file, allCommandsRule) } }
    catch (error) { return { enabled: false, error: (error as Error).message } }
  }

  setEnabled(enabled: boolean): CodexStatus {
    if (typeof enabled !== 'boolean') throw new Error('Invalid Codex integration setting')
    if (matchesRule(this.file, allCommandsRule) !== enabled) {
      if (enabled) {
        const accepted = this.confirm()
        this.remember()
        if (accepted) installRule(this.file, allCommandsRule)
      } else {
        unlinkSync(this.file)
      }
    }
    return this.status()
  }
}
