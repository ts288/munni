import type { Plan } from './plan'
import { testLevel, unfinishedImplementation, type Work } from './work'

export interface DevPlan {
  project: string
  composeFile: string
  services: { name: string; worktree: string; paths?: string[] }[]
  scenarios: string[]
}

export type DevAction = 'inspect' | 'deploy' | 'logs' | 'verify' | 'manual'

export interface DevInput {
  taskId: string
  planId: string
  revision: number
  action: DevAction
  preview?: string
  initial?: string[]
  redeploy?: boolean
  service?: string
  scenario?: number
  checked?: boolean
}

export interface DevContainer {
  name: string
  health: 'healthy' | 'running' | 'starting' | 'unhealthy' | 'stopped' | 'missing'
  image?: string
}

export interface DevService extends DevContainer {
  change: 'same' | 'source' | 'image' | 'missing' | 'unknown' | 'workspace'
  owner?: string
  builtAt?: number
  failure?: string
}

export interface DevStatus {
  taskId: string
  planId: string
  revision: number
  label: string
  preview: string
  services: DevService[]
  lastDeployment?: string[]
  retained: DevContainer[]
  checks: boolean[]
  logs?: { service: string; text: string }
  notice?: string
}

function fields(value: unknown, allowed: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) throw new Error('Dev 설정의 필드를 확인해 주세요.')
  return value as Record<string, unknown>
}

function text(value: unknown, key: string, pattern = /./) {
  if (typeof value !== 'string' || !value.trim() || /\p{Cc}/u.test(value) || !pattern.test(value.trim())) {
    throw new Error('dev.' + key + ' 값이 올바르지 않아요.')
  }
  return value.trim()
}

function path(value: unknown, key: string, absolute: boolean) {
  const name = text(value, key)
  if (name.startsWith('/') !== absolute || name.split('/').includes('..') || /^\/*\.*\/*$/.test(name) && absolute) {
    throw new Error('dev.' + key + (absolute ? '에는 절대 경로가 필요해요.' : '에는 worktree 내부의 상대 경로가 필요해요.'))
  }
  return name
}

export function parseDevPlan(raw: unknown): DevPlan {
  const dev = fields(raw, ['project', 'composeFile', 'services', 'scenarios'])
  const project = text(dev.project, 'project', /^[a-z0-9][a-z0-9_-]*$/)
  const composeFile = path(dev.composeFile, 'composeFile', true)
  if (!Array.isArray(dev.services) || !dev.services.length) throw new Error('dev.services에 빌드할 서비스를 지정해 주세요.')
  const services = dev.services.map(item => {
    const service = fields(item, ['name', 'worktree', 'paths'])
    const name = text(service.name, 'services.name', /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/)
    const worktree = path(service.worktree, 'services.worktree', true)
    if (service.paths === undefined) return { name, worktree }
    if (!Array.isArray(service.paths) || !service.paths.length) throw new Error('dev.services.paths가 비어 있어요.')
    return { name, worktree, paths: service.paths.map(p => path(p, 'services.paths', false)) }
  })
  if (new Set(services.map(s => s.name)).size !== services.length) throw new Error('dev.services 이름이 중복됐어요.')
  const scenarios = dev.scenarios === undefined ? [] : dev.scenarios
  if (!Array.isArray(scenarios)) throw new Error('dev.scenarios에는 목록이 필요해요.')
  return { project, composeFile, services, scenarios: scenarios.map(s => text(s, 'scenarios')) }
}

export function deployTargets(services: DevService[], initial: string[] = [], redeploy?: string[]) {
  const changed = services.filter(s => s.change === 'unknown' ? initial.includes(s.name) : s.change !== 'same')
  if (changed.length || !redeploy?.length) return changed
  const previous = services.filter(s => s.change === 'same' && redeploy.includes(s.name))
  return previous.length === redeploy.length ? previous : []
}

export function readyForChecks(services: DevService[]) {
  return services.length > 0 && services.every(s => s.change === 'same' && !s.failure &&
    (s.health === 'healthy' || s.health === 'running'))
}

export function unpassedTests(plan: Plan, work: Work) {
  const labels = { failed: '실패', skipped: '생략', not_run: '미실행', stale: '재검증 필요' }
  const results = new Map(work.checks.filter(c => c.planTaskId === plan.taskId).map(c => [c.id, c]))
  return plan.tests.flatMap(test => {
    const check = results.get(test.id)
    const status = check?.status ?? 'not_run'
    if (status === 'passed') return []
    const level = testLevel(test) === 'unit' ? '단위' : '통합'
    return [{ id: test.id, status, seq: check?.last?.seq, label: level + ' · ' + labels[status] + ' · ' + test.name }]
  })
}

export function devBlocker(plan: Plan, work: Work) {
  if (work.rootId !== plan.taskId) return '상위 작업의 Dev 설정을 확인해 주세요.'
  const unfinished = unfinishedImplementation(plan, id => work.nodes.find(n => n.id === id)?.status)
  if (unfinished !== undefined) return '작업 완료 대기 · ' + unfinished
}
