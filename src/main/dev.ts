import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { writeJson } from '../runtime/json-file'
import { localContexts } from '../runtime/dev-link'
import {
  deployTargets, parseDevPlan, readyForChecks, type DevContainer, type DevInput,
  type DevPlan, type DevService, type DevStatus,
} from '../shared/dev'
import type { Plan } from '../shared/plan'

type Runner = (args: string[], cwd: string) => Promise<string>
const deploymentTimeout = 900000
const execute = promisify(execFile)
const docker: Runner = async (args, cwd) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('COMPOSE_')))
  // Finder launches Electron with a minimal PATH, including for credential helpers.
  if (process.platform === 'darwin') env.PATH = [env.PATH, '/usr/local/bin', '/opt/homebrew/bin',
    join(homedir(), '.docker', 'bin'), '/Applications/Docker.app/Contents/Resources/bin'].filter(Boolean).join(':')
  const { stdout } = await execute('docker', args, {
    cwd, encoding: 'utf8', timeout: args.includes('build') || args.includes('up') ? deploymentTimeout : 30000,
    maxBuffer: 16 * 1024 * 1024, env: { ...env, COMPOSE_REMOVE_ORPHANS: 'false' },
  })
  return stdout
}

interface Build {
  taskId: string
  planId: string
  input: string
  image: string
  at: number
}

interface SavedService {
  name: string
  build?: Build
  failure?: { taskId: string; message: string }
}

interface SavedProject {
  services: SavedService[]
  lastDeployment?: { taskId: string; planId: string; names: string[] }
  manual?: { preview: string; checks: boolean[] }
}

interface ConfigService {
  build?: { context: string; dockerfile?: string; dockerfile_inline?: string; additional_contexts?: Record<string, string> }
  image?: string
}

type Config = { name: string; services: Record<string, ConfigService> }

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function inside(root: string, file: string) {
  return file === root || file.startsWith(root + '/')
}

// Hash the files on disk, including untracked changes. Never descend through a symlink.
async function fingerprint(service: DevPlan['services'][number], config: ConfigService, plan: Plan) {
  const invalid = new Error(service.name + '의 빌드 경로와 최종 통합 worktree를 확인해 주세요.')
  const build = config?.build
  if (!build?.context || !isAbsolute(build.context) ||
      (plan.groups && !plan.groups.some(g => g.worktree && isAbsolute(g.worktree) && resolve(g.worktree) === resolve(service.worktree)))) throw invalid
  const root = await realpath(service.worktree)
  const context = await realpath(build.context)
  if (root === '/' || !inside(root, context) || !(await stat(context)).isDirectory()) throw invalid
  const inputs = new Set(service.paths?.map(p => resolve(root, p)) ?? [context])
  for (const extra of Object.values(build.additional_contexts ?? {})) {
    if (!isAbsolute(extra)) throw invalid
    const dir = await realpath(extra)
    if (!inside(root, dir)) throw invalid
    inputs.add(dir)
  }

  const dockerfile = resolve(context, build.dockerfile ?? 'Dockerfile')
  if (!build.dockerfile_inline) {
    const actual = await realpath(dockerfile)
    if (!inside(root, actual) || !(await stat(actual)).isFile()) throw invalid
    inputs.add(actual)
    inputs.add(dockerfile + '.dockerignore')
  }
  inputs.add(join(context, '.dockerignore'))
  const hash = createHash('sha256').update(digest([config, root, service.paths]))
  async function visit(file: string) {
    const info = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    hash.update(JSON.stringify([relative(root, file), info?.mode, info?.isFile() ? info.size : 0]))
    if (!info) return
    if (info.isSymbolicLink()) {
      hash.update(JSON.stringify(await readlink(file)))
    } else if (info.isDirectory()) {
      for (const name of (await readdir(file)).sort()) {
        if (name !== '.git') await visit(join(file, name))
      }
    } else if (info.isFile()) {
      if (info.size < 1024 * 1024) hash.update(await readFile(file))
      else for await (const chunk of createReadStream(file)) hash.update(chunk)
    } else throw invalid
  }
  for (const file of [...inputs].sort()) {
    if (!inside(root, file)) throw invalid
    const actual = await realpath(file).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (actual && !inside(root, actual)) throw invalid
    await visit(file)
  }
  return hash.digest('hex')
}

// Request only these fields. Container environment and health check output may contain secrets.
const inspectFormat = [
  '{{.Id}}', '{{index .Config.Labels "com.docker.compose.service"}}', '{{.Image}}', '{{.State.Status}}',
  '{{with index .State "Health"}}{{.Status}}{{end}}', '{{index .Config.Labels "com.docker.compose.oneoff"}}',
].join('\t')

type Instance = Required<DevContainer> & { id: string }

async function containers(project: string, command: (stage: string, ...args: string[]) => Promise<string>) {
  const ids = (await command('프로젝트 조회', 'ps', '--all', '--quiet', '--no-trunc', '--filter',
    'label=com.docker.compose.project=' + project)).trim().split(/\s+/).filter(Boolean).sort()
  const invalid = new Error('기존 Compose 프로젝트의 컨테이너를 확인할 수 없어요.')
  if (!ids.length || ids.some(id => !/^[a-f0-9]{64}$/.test(id))) throw invalid
  const lines = (await command('컨테이너 조회', 'inspect', '--type', 'container', '--format', inspectFormat, ...ids))
    .trimEnd().split('\n')
  const found: Instance[] = []
  for (const line of lines) {
    const [id, name, image, state, health, oneoff] = line.split('\t')
    if (oneoff?.toLowerCase() === 'true') continue
    if (!ids.includes(id) || !/^[a-zA-Z0-9][\w.-]*$/.test(name) || !/^sha256:[a-f0-9]{64}$/.test(image)) throw invalid
    found.push({ id, name, image, health: state !== 'running' ? 'stopped' : !health ? 'running'
      : health === 'healthy' || health === 'starting' ? health : 'unhealthy' })
  }
  if (!found.length || lines.length !== ids.length) throw invalid
  return found
}

function summarize(name: string, instances: Instance[]): DevContainer {
  const matches = instances.filter(i => i.name === name)
  const states = ['stopped', 'unhealthy', 'starting', 'running', 'healthy'] as const
  const health = states.find(state => matches.some(i => i.health === state)) ?? 'missing'
  const image = matches.every(i => i.image === matches[0].image) ? matches[0]?.image : undefined
  return { name, health, image }
}

// A health transition during a sibling's build must not change the approved targets.
function identities(live: Instance[], except?: string) {
  return digest(live.filter(i => i.name !== except).map(i => [i.name, i.id, i.image]))
}

function describe(live: DevContainer, saved: SavedService, input: string, plan: Plan): DevService {
  const build = saved.build
  const change = live.health === 'missing' ? 'missing' : !build ? 'unknown' :
    build.image !== live.image ? 'image' : build.taskId !== plan.taskId || build.planId !== plan.id ? 'workspace' :
    build.input !== input ? 'source' : 'same'
  return { ...live, change, owner: build?.taskId, builtAt: build?.at,
    failure: saved.failure?.taskId === plan.taskId ? saved.failure.message : undefined }
}

function label({ services, checks }: DevStatus) {
  if (services.some(s => s.failure)) return '배포 실패'
  if (services.some(s => s.change === 'workspace')) return '다른 Workspace'
  if (services.some(s => s.change === 'unknown')) return '첫 빌드 대상 선택'
  if (services.some(s => s.change !== 'same')) return '배포 필요'
  if (services.some(s => s.health === 'unhealthy' || s.health === 'stopped')) return '상태 확인 필요'
  if (services.some(s => s.health === 'starting')) return '시작 중'
  if (checks.includes(false)) return '수동 확인 대기'
  return services.some(s => s.health === 'running') ? '실행 중' : '검증 완료'
}

function safeLogs(output: string) {
  const plain = output.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' ')
  const secret = /pass|pwd|secret|token|auth|cookie|session|credential|bearer|key|signature|:\/\/|[\w+/=-]{32,}/i
  return plain.split('\n').slice(-81).map(line => secret.test(line) ? '[민감 정보가 포함될 수 있는 줄 숨김]' : line.slice(0, 300))
    .join('\n').trim()
}

export class DevManager {
  private pending = Promise.resolve()

  constructor(private dataDirectory: string, private runDocker: Runner = docker) {}

  // A second workspace may select the same Compose project during a deployment.
  run(plan: Plan, input: DevInput, validate?: () => Promise<void>): Promise<DevStatus> {
    const result = this.pending.then(() => this.perform(plan, input, validate))
    this.pending = result.then(() => {}, () => {})
    return result
  }

  private async perform(plan: Plan, input: DevInput, validate?: () => Promise<void>): Promise<DevStatus> {
    const { action, taskId, planId, revision } = input
    if (taskId !== plan.taskId || planId !== plan.id || revision !== plan.revision ||
        !['inspect', 'deploy', 'logs', 'verify', 'manual'].includes(action)) throw new Error('Dev 요청과 계획을 확인해 주세요.')
    const dev = parseDevPlan(plan.dev)
    const { project, composeFile } = dev
    const base = ['compose', '--project-name', project, '--file', composeFile]
    const compose = [...base]
    const override = join(this.dataDirectory, 'dev', digest([planId, revision, dev]) + '.override.json')
    if (!plan.groups) compose.push('--file', override)
    const command = async (stage: string, ...args: string[]) => {
      try {
        return await this.runDocker(args, dirname(composeFile))
      } catch {
        // execFile errors include raw stdout, stderr and the command.
        throw new Error(stage + ' 실패 · Docker와 Compose 설정을 확인해 주세요.')
      }
    }
    const file = join(this.dataDirectory, 'dev', digest(project) + '.json')
    const state: SavedProject = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { services: [] }
    const saved = dev.services.map(({ name }) => {
      const existing = state.services.find(s => s.name === name)
      if (existing) return existing
      const entry: SavedService = { name }
      state.services.push(entry)
      return entry
    })
    const configuration = async (args: string[]): Promise<Config> => {
      const raw = await command('Compose 구성 조회', ...args, 'config', '--format', 'json')
      try {
        const config = JSON.parse(raw)
        if (config.name !== project || !config.services) throw new Error()
        return config
      } catch { throw new Error('Compose 프로젝트 구성을 확인할 수 없어요.') }
    }
    const observe = async () => {
      if (!plan.groups) {
        const original = await configuration(base)
        writeJson(override, await localContexts(this.dataDirectory, plan, original.services))
      }
      const config = await configuration(compose)
      const inputs = await Promise.all(dev.services.map(service =>
        fingerprint(service, config.services[service.name], plan).catch(() => {
          throw new Error(service.name + '의 빌드 입력과 최종 통합 worktree를 확인해 주세요.')
        })))
      return { config, inputs, live: await containers(project, command) }
    }
    const present = ({ inputs, live }: { inputs: string[]; live: Instance[] }): DevStatus => {
      const services = saved.map((entry, i) => {
        const current = summarize(entry.name, live)
        const service = describe(current, entry, inputs[i], plan)
        if (action === 'verify' && service.failure && service.change === 'same') {
          entry.failure = undefined
          service.failure = undefined
        }
        return service
      })
      const retained = [...new Set(live.map(c => c.name))].sort().filter(name => !saved.some(s => s.name === name))
        .map(name => summarize(name, live))
      const last = state.lastDeployment
      // Older snapshots record individual builds, not which services ran together.
      const lastDeployment = last?.taskId === taskId && last.planId === planId ? last.names : undefined
      const preview = digest([taskId, planId, revision, dev, inputs, identities(live), saved.map(s => s.build),
        ...(last ? [last] : [])])
      const checks = state.manual?.preview === preview ? state.manual.checks : dev.scenarios.map(() => false)
      return { taskId, planId, revision, label: '', preview, services, retained, checks, lastDeployment }
    }

    let observed = await observe()
    let status = present(observed)
    if ((action === 'deploy' || action === 'manual') && input.preview !== status.preview) {
      status.notice = '파일이나 컨테이너가 달라져 중단했어요. 새 미리보기를 확인해 주세요.'
    } else if (action === 'deploy') {
      if (input.initial !== undefined && (!Array.isArray(input.initial) ||
          input.initial.some(name => !status.services.some(s => s.name === name && s.change === 'unknown')))) {
        throw new Error('첫 빌드 대상을 확인해 주세요.')
      }
      const targets = deployTargets(status.services, input.initial, input.redeploy === true ? status.lastDeployment : undefined)
      const recreate = targets.every(s => s.change === 'same') ? ['--force-recreate'] : []
      if (!targets.length) status.notice = '빌드할 서비스가 없어요.'
      for (const { name } of targets) {
        const index = saved.findIndex(s => s.name === name)
        const entry = saved[index]
        const tag = observed.config.services[name].image ?? project + '-' + name
        if (!/^[a-zA-Z0-9][\w./:-]*$/.test(tag)) throw new Error('빌드 이미지 이름을 확인해 주세요.')
        state.manual = undefined
        try {
          await validate?.()
          await command('빌드', ...compose, 'build', name)
          const image = (await command('빌드 이미지 조회', 'image', 'inspect', '--format', '{{.Id}}', tag)).trim()
          if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('빌드 이미지 ID를 확인할 수 없어요.')
          const beforeUp = await observe()
          if (present(beforeUp).preview !== status.preview) throw new Error('빌드 중 입력이나 컨테이너가 달라져 중단했어요.')
          await validate?.()
          await command('기동', ...compose, 'up', '--detach', '--no-deps', '--no-build', '--pull', 'never', ...recreate, name)
          const after = await observe()
          if (after.inputs[index] !== observed.inputs[index] || summarize(name, after.live).image !== image) {
            throw new Error('빌드 입력 또는 실행 이미지가 예상과 달라요.')
          }
          entry.build = { taskId, planId, input: after.inputs[index], image, at: Date.now() }
          entry.failure = undefined
          status = present(after)
          if (after.inputs.some((value, i) => value !== observed.inputs[i]) ||
              identities(after.live, name) !== identities(observed.live, name)) {
            status.notice = '배포 중 다른 서비스가 바뀌어 남은 배포를 중단했어요.'
            break
          }
          observed = after
        } catch (error) {
          entry.failure = { taskId, message: (error as Error).message }
          writeJson(file, state)
          status = present(await observe())
          break
        }
        writeJson(file, state)
      }
      const names = targets.map(s => s.name)
      const deployed = () => status.services.filter(s => names.includes(s.name))
      if (names.length && !status.notice && !deployed().some(s => s.failure)) {
        state.lastDeployment = { taskId, planId, names }
        writeJson(file, state)
        status = present(observed)
        // Start all selected services before waiting for health checks that can depend on one another.
        const deadline = Date.now() + deploymentTimeout
        let polled = false
        const replaced = '기동 확인 중 컨테이너가 달라졌어요. 새 미리보기를 확인해 주세요.'
        while (deployed().some(s => s.health === 'starting') &&
            !deployed().some(s => s.health === 'stopped' || s.health === 'unhealthy')) {
          if (Date.now() >= deadline) {
            status.notice = '서비스 기동 확인 시간이 초과됐어요. 상태를 재검증해 주세요.'
            break
          }
          await delay(1000)
          polled = true
          const live = await containers(project, command)
          status = present({ inputs: observed.inputs, live })
          if (identities(live) !== identities(observed.live)) {
            status.notice = replaced
            break
          }
        }
        // Health checks can take minutes. Refresh build inputs once before
        // offering another deployment, without hashing the tree on every poll.
        if (polled) {
          const latest = await observe()
          const notice = identities(latest.live) !== identities(observed.live) ? replaced : status.notice
          status = { ...present(latest), notice }
        }
      }
    } else if (action === 'manual') {
      const { scenario, checked } = input
      if (scenario === undefined || !Number.isSafeInteger(scenario) || scenario < 0 || scenario >= dev.scenarios.length ||
          typeof checked !== 'boolean' || !readyForChecks(status.services)) throw new Error('서비스 상태와 시나리오를 확인해 주세요.')
      await validate?.()
      status.checks[scenario] = checked
      state.manual = { preview: status.preview, checks: status.checks }
    } else if (action === 'logs') {
      const service = input.service
      if (!service || !saved.some(s => s.name === service)) throw new Error('로그를 볼 서비스를 확인해 주세요.')
      const logs = await command('로그 조회', ...compose, 'logs', '--no-color', '--no-log-prefix', '--tail', '80', service)
      status.logs = { service, text: safeLogs(logs) }
    }
    status.label = label(status)
    if (action !== 'inspect' && action !== 'logs') writeJson(file, state)
    return status
  }
}
