import { execFile } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { devBlocker, parseDevPlan, type DevPlan } from '../shared/dev'
import type { Plan } from '../shared/plan'
import type { Work } from '../shared/work'
import { approvedTargets, removeTargets } from './dev-targets'
import { writeJson } from './json-file'

// Older plans have neither a managed integration checkout nor a Dev block.
// A local deployment target must never rewrite the reviewed plan or its evidence.
type Checkout = { root: string; repository: string; branch: string }
type Link = { planId: string; revision: number; dev: DevPlan; checkouts: Checkout[] }
const file = (directory: string, taskId: string) => join(directory, 'dev-links', encodeURIComponent(taskId) + '.json')
const execute = promisify(execFile)

export function removeDevLink(directory: string, taskId: string) {
  removeTargets(directory, taskId)
  rmSync(file(directory, taskId), { force: true })
}

async function checkout(path: string): Promise<Checkout> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const { stdout } = await execute('git', ['--no-optional-locks', 'rev-parse', '--show-toplevel',
    '--path-format=absolute', '--git-common-dir', '--abbrev-ref', 'HEAD'], { cwd: path, env, timeout: 5000 })
  const [root, repository, branch] = stdout.trimEnd().split('\n')
  if (!repository || !branch || branch === 'HEAD' || await realpath(path) !== root) {
    throw new Error('브랜치가 연결된 Git worktree 최상위 경로를 지정해 주세요.')
  }
  return { root, repository, branch }
}

function read(directory: string, plan: Plan): Link | undefined {
  if (plan.groups) return
  try {
    const link: Link = JSON.parse(readFileSync(file(directory, plan.taskId), 'utf8'))
    if (link.planId === plan.id && link.revision === plan.revision) return { ...link, dev: parseDevPlan(link.dev) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export function withLocalDev(directory: string, plan: Plan | null) {
  if (!plan) return plan
  const targets = approvedTargets(directory, plan)
  if (targets?.dev || targets && plan.groups) return { ...plan, dev: targets.dev, devBuild: targets.build }
  if (plan.dev) return plan
  const link = read(directory, plan)
  return link ? { ...plan, dev: link.dev } : plan
}

export async function linkDev(directory: string, plan: Plan, work: Work, raw: unknown) {
  if (plan.dev || plan.groups) throw new Error('그룹이나 Dev 설정이 있는 계획은 기존 계획에서 변경해 주세요.')
  const blocker = devBlocker(plan, work)
  if (blocker) throw new Error(blocker)
  const dev = parseDevPlan(raw)
  if (!(await stat(dev.composeFile)).isFile()) throw new Error('Compose 파일을 확인해 주세요.')
  const checkouts = await Promise.all(dev.services.map(s => checkout(s.worktree)))
  const link: Link = { planId: plan.id, revision: plan.revision, dev, checkouts }
  writeJson(file(directory, plan.taskId), link)
  return dev
}

// Only redirect an existing service to another checkout of the SAME repository.
export async function localContexts(directory: string, plan: Plan, base: Record<string, { build?: { context: string } }>) {
  if (plan.groups && plan.dev) {
    const services = await Promise.all(plan.dev.services.map(async service => {
      const group = plan.groups!.find(g => g.worktree === service.worktree)
      const context = base[service.name]?.build?.context
      if (!group?.repository || !context) throw new Error('Compose 빌드 경로를 확인해 주세요.')
      const source = await checkout(context)
      const target = await checkout(service.worktree)
      if (source.repository !== target.repository || source.repository !== (await checkout(group.repository)).repository) {
        throw new Error(service.name + '의 Compose 저장소가 계획과 달라요.')
      }
      return [service.name, { build: { context: target.root } }]
    }))
    return { services: Object.fromEntries(services) }
  }
  const link = read(directory, plan)
  if (!link || JSON.stringify(link.dev) !== JSON.stringify(plan.dev)) throw new Error('Dev 연결이 변경됐어요. 다시 조회해 주세요.')
  const services = await Promise.all(link.dev.services.map(async (s, i) => {
    const context = base[s.name]?.build?.context
    const target = await checkout(s.worktree)
    const saved = link.checkouts[i]
    if (!context || saved?.root !== target.root || saved.branch !== target.branch ||
        saved.repository !== target.repository || (await checkout(context)).repository !== target.repository) {
      throw new Error(s.name + '의 Compose 저장소와 연결한 worktree 브랜치를 확인해 주세요.')
    }
    return [s.name, { build: { context: target.root } }]
  }))
  return { services: Object.fromEntries(services) }
}
