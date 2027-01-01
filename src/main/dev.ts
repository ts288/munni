import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { writeJson } from '../runtime/json-file'
import { localContexts } from '../runtime/dev-link'
import {
  parseDevPlan, readyForChecks, type DevContainer, type DevInput,
  type DevPlan, type DevService, type DevStatus,
} from '../shared/dev'
import type { Plan } from '../shared/plan'
import { discoverTargets, type Runner } from './dev-discovery'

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

interface Artifact extends Build {
  name: string
  tag: string
}

interface Prepared {
  revision: number
  settings: string
  artifacts: Artifact[]
}

interface SavedService {
  name: string
  build?: Build
  failure?: { taskId: string; message: string; stage?: 'build' | 'deploy' }
}

interface SavedProject {
  services: SavedService[]
  batches?: Record<string, Prepared>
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

async function copiesJar(build: NonNullable<ConfigService['build']>) {
  const contents = build.dockerfile_inline ?? await readFile(resolve(build.context, build.dockerfile ?? 'Dockerfile'), 'utf8')
  return /^\s*COPY\s+(?:--chown=\S+\s+)?(?:\.\/)?build\/libs\/\*\.jar\s+/im.test(contents)
}

// Hash the files on disk, including untracked changes. Never descend through a symlink.
async function fingerprint(service: DevPlan['services'][number], config: ConfigService, plan: Plan, preparingJar: boolean) {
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
  const jar = (service.paths || preparingJar) && await copiesJar(build)
  if (service.paths && jar) inputs.add(join(context, 'build/libs'))
  inputs.add(join(context, '.dockerignore'))
  const hash = createHash('sha256').update(digest([config, root, service.paths]))
  // Compare source inputs across Gradle, while keeping generated artifacts
  // and caches in the full fingerprint used by Docker and deployment.
  const source = preparingJar && jar ? hash.copy() : undefined
  const generated = [join(context, 'build'), join(context, '.gradle')]
  async function visit(file: string) {
    const includeSource = source && !generated.some(dir => inside(dir, file))
    function add(data: string | Buffer) {
      hash.update(data)
      if (includeSource) source!.update(data)
    }
    const info = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    add(JSON.stringify([relative(root, file), info?.mode, info?.isFile() ? info.size : 0]))
    if (!info) return
    if (info.isSymbolicLink()) {
      add(JSON.stringify(await readlink(file)))
    } else if (info.isDirectory()) {
      for (const name of (await readdir(file)).sort()) {
        if (name !== '.git') await visit(join(file, name))
      }
    } else if (info.isFile()) {
      if (info.size < 1024 * 1024) add(await readFile(file))
      else for await (const chunk of createReadStream(file)) add(chunk)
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
  return { input: hash.digest('hex'), source: source?.digest('hex') }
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

function label({ services, checks, prepared }: DevStatus) {
  if (services.some(s => s.failure)) return '배포 실패'
  if (services.some(s => s.change !== 'same' || s.preparedImage && s.preparedImage !== s.image)) {
    return prepared ? '배포 가능' : '빌드 필요'
  }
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

  constructor(readonly dataDirectory: string, private runDocker: Runner = docker,
    private runGradle: Runner = async (args, cwd) => {
      await execute('./gradlew', args, { cwd, timeout: deploymentTimeout, maxBuffer: 16 * 1024 * 1024 })
      return ''
    }) {}

  discover(plan: Plan) {
    return discoverTargets(this.dataDirectory, plan, this.runDocker)
  }

  private async prepareJar(config: ConfigService) {
    const build = config.build!
    const cwd = build.context
    try {
      if (!(await lstat(join(cwd, 'gradlew'))).isFile()) throw new Error()
      const script = await readFile(join(cwd, 'build.gradle.kts'), 'utf8').catch(() => readFile(join(cwd, 'build.gradle'), 'utf8'))
      await this.runGradle([script.includes('org.springframework.boot') ? 'bootJar' : 'jar'], cwd)
      const libs = join(cwd, 'build/libs')
      const jars = (await readdir(libs)).filter(name => name.endsWith('.jar'))
      if (jars.length !== 1 || !(await lstat(join(libs, jars[0]))).isFile() ||
          !inside(await realpath(cwd), await realpath(libs))) throw new Error()
    } catch { throw new Error('Gradle 빌드와 build/libs의 단일 JAR 파일을 확인해 주세요.') }
  }

  // A second workspace may select the same Compose project during a deployment.
  run(plan: Plan, input: DevInput, validate?: () => Promise<void>): Promise<DevStatus> {
    const result = this.pending.then(() => this.perform(plan, input, validate))
    this.pending = result.then(() => {}, () => {})
    return result
  }

  private async perform(plan: Plan, input: DevInput, validate?: () => Promise<void>): Promise<DevStatus> {
    const { action, taskId, planId, revision } = input
    if (taskId !== plan.taskId || planId !== plan.id || revision !== plan.revision ||
        !['inspect', 'build', 'deploy', 'logs', 'verify', 'manual'].includes(action)) throw new Error('Dev 요청과 계획을 확인해 주세요.')
    const dev = parseDevPlan(plan.dev)
    const { project, composeFile } = dev
    const base = ['compose', '--project-name', project, '--file', composeFile]
    const compose = [...base]
    const override = join(this.dataDirectory, 'dev', digest([planId, revision, dev]) + '.override.json')
    const redirect = !plan.groups || plan.devBuild?.redirect
    const buildOnly = plan.devBuild?.buildOnly
    if (buildOnly && !['inspect', 'build'].includes(action)) throw new Error('배포할 Compose 프로젝트가 지정되지 않았어요.')
    if (redirect) compose.push('--file', override)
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
    const batchKey = digest([taskId, planId])
    const batches = state.batches ??= {}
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
    const observe = async (preparingJar = false) => {
      if (redirect) {
        const original = await configuration(base)
        writeJson(override, await localContexts(this.dataDirectory, plan, original.services))
      }
      const config = await configuration(compose)
      const fingerprints = await Promise.all(dev.services.map(service =>
        fingerprint(service, config.services[service.name], plan, preparingJar).catch(() => {
          throw new Error(service.name + '의 빌드 입력과 최종 통합 worktree를 확인해 주세요.')
        })))
      return { config, inputs: fingerprints.map(f => f.input), sources: fingerprints.map(f => f.source),
        live: action === 'build' || buildOnly ? [] : await containers(project, command) }
    }
    const present = ({ inputs, live }: { inputs: string[]; live: Instance[] }): DevStatus => {
      const batch = batches[batchKey]
      const prepared = !!batch && batch.revision === revision && batch.settings === digest(dev) &&
        batch.artifacts.length === saved.length && batch.artifacts.every((a, i) =>
          a.taskId === taskId && a.planId === planId && a.name === saved[i].name && a.input === inputs[i])
      const services = saved.map((entry, i) => {
        const service = describe(summarize(entry.name, live), entry, inputs[i], plan)
        if (prepared) service.preparedImage = batch.artifacts[i].image
        if (action === 'verify' && service.failure && service.change === 'same') {
          entry.failure = undefined
          service.failure = undefined
        }
        return service
      })
      const retained = [...new Set(live.map(c => c.name))].sort().filter(name => !saved.some(s => s.name === name))
        .map(name => summarize(name, live))
      const preview = digest([taskId, planId, revision, dev, inputs, identities(live), saved.map(s => s.build), batch])
      const checks = state.manual?.preview === preview ? state.manual.checks : dev.scenarios.map(() => false)
      return { taskId, planId, revision, label: '', preview, services, retained, checks, prepared }
    }

    // Use a private tag for each build. A workspace build must not move a shared Compose tag.
    const imageOverride = join(this.dataDirectory, 'dev', digest([planId, revision, dev]) + '.images.json')
    const commands = [...compose, '--file', imageOverride]
    const pin = (images: { name: string; tag: string }[]) => writeJson(imageOverride, {
      services: Object.fromEntries(images.map(({ name, tag }) => [name, { image: tag }])),
    })
    const imageId = async (tag: string) => {
      const image = (await command('빌드 이미지 조회', 'image', 'inspect', '--format', '{{.Id}}', tag)).trim()
      if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('빌드 이미지 ID를 확인할 수 없어요.')
      return image
    }
    const checkTag = async (artifact: Artifact) => {
      if (await imageId(artifact.tag) !== artifact.image) throw new Error(artifact.name + '의 빌드 이미지가 바뀌었어요. 다시 빌드해 주세요.')
    }

    let observed = await observe(action === 'build')
    let status = present(observed)
    if ((action === 'deploy' || action === 'manual') && input.preview !== status.preview) {
      status.notice = '파일이나 컨테이너가 달라져 중단했어요. 새 미리보기를 확인해 주세요.'
    } else if (action === 'build') {
      await validate?.()
      delete batches[batchKey]
      for (const entry of saved) {
        if (entry.failure?.taskId === taskId) entry.failure = undefined
      }
      writeJson(file, state)
      const tags = saved.map(({ name }) => ({ name, tag: 'munni-dev:' + randomUUID() }))
      const artifacts: Artifact[] = []
      let entry = saved[0]
      try {
        const contexts = new Set<string>()
        for (const [index, service] of saved.entries()) {
          entry = service
          const config = observed.config.services[entry.name]
          if (contexts.has(config.build!.context) || !observed.sources[index]) continue
          await validate?.()
          await this.prepareJar(config)
          contexts.add(config.build!.context)
        }
        if (contexts.size) {
          const after = await observe(true)
          const changed = after.sources.findIndex((source, i) => source !== observed.sources[i])
          if (changed !== -1) {
            entry = saved[changed]
            throw new Error('Gradle 빌드 중 입력이 달라져 중단했어요. 다시 빌드해 주세요.')
          }
          observed = after
        }
        pin(tags)
        for (const [index, target] of tags.entries()) {
          entry = saved[index]
          await validate?.()
          await command('빌드', ...commands, 'build', target.name)
          const image = await imageId(target.tag)
          const after = await observe()
          if (after.inputs.some((value, i) => value !== observed.inputs[i])) throw new Error('빌드 중 입력이 달라져 중단했어요.')
          artifacts.push({ ...target, taskId, planId, input: after.inputs[index], image, at: Date.now() })
          observed = after
        }
        await Promise.all(artifacts.map(checkTag))
        await validate?.()
        batches[batchKey] = { revision, settings: digest(dev), artifacts }
      } catch (error) {
        entry.failure = { taskId, message: (error as Error).message, stage: 'build' }
        writeJson(file, state)
        observed = await observe()
      }
      // A build does not require a running project. Only deployment needs live identities.
      if (!buildOnly) observed.live = await containers(project, command).catch(() => [])
      status = present(observed)
    } else if (action === 'deploy') {
      if (!status.prepared) throw new Error('현재 계획과 빌드 입력에 맞는 이미지가 없어요. 다시 빌드해 주세요.')
      const { artifacts } = batches[batchKey]
      await validate?.()
      await Promise.all(artifacts.map(checkTag))
      pin(artifacts)
      state.manual = undefined
      for (const [index, artifact] of artifacts.entries()) {
        const { name, image } = artifact
        const entry = saved[index]
        try {
          const beforeUp = await observe()
          if (present(beforeUp).preview !== status.preview) throw new Error('빌드 입력이나 컨테이너가 달라져 중단했어요.')
          await validate?.()
          await checkTag(artifact)
          await command('기동', ...commands, 'up', '--detach', '--no-deps', '--no-build', '--pull', 'never', '--force-recreate', name)
          const after = await observe()
          if (after.inputs[index] !== artifact.input || summarize(name, after.live).image !== image) {
            throw new Error('빌드 입력 또는 실행 이미지가 예상과 달라요.')
          }
          entry.build = artifact
          entry.failure = undefined
          status = present(after)
          if (after.inputs.some((value, i) => value !== observed.inputs[i]) ||
              identities(after.live, name) !== identities(observed.live, name)) {
            status.notice = '배포 중 다른 서비스가 바뀌어 남은 배포를 중단했어요.'
            break
          }
          observed = after
        } catch (error) {
          entry.failure = { taskId, message: (error as Error).message, stage: 'deploy' }
          writeJson(file, state)
          status = present(await observe())
          break
        }
        writeJson(file, state)
      }
      if (!status.notice && !status.services.some(s => s.failure)) {
        // Start all selected services before waiting for health checks that can depend on one another.
        const deadline = Date.now() + deploymentTimeout
        let polled = false
        const replaced = '기동 확인 중 컨테이너가 달라졌어요. 새 미리보기를 확인해 주세요.'
        while (status.services.some(s => s.health === 'starting') &&
            !status.services.some(s => s.health === 'stopped' || s.health === 'unhealthy')) {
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
    if (status.prepared && (action === 'inspect' || action === 'verify')) {
      try { await Promise.all(batches[batchKey].artifacts.map(checkTag)) }
      catch {
        status.prepared = false
        for (const service of status.services) service.preparedImage = undefined
        status.notice = '빌드 이미지가 없거나 변경됐어요. 다시 빌드해 주세요.'
      }
    }
    status.label = saved.some(s => s.failure?.taskId === taskId && s.failure.stage === 'build') ? '빌드 실패' :
      buildOnly && status.prepared ? '빌드 완료' : label(status)
    if (action !== 'inspect' && action !== 'logs') writeJson(file, state)
    return status
  }
}
