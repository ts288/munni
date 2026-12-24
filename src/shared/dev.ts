export interface DevPlan {
  project: string
  composeFile: string
  services: { name: string; worktree: string; paths?: string[] }[]
  scenarios: string[]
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
