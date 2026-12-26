import { resolve } from 'node:path'
import { requireIntegrated } from '../runtime/group-git'
import { withLocalDev } from '../runtime/dev-link'
import { dataDirectory } from '../runtime/paths'
import { devBlocker, unpassedTests, type DevInput } from '../shared/dev'
import type { DevManager } from './dev'
import type { ServerClient } from './server-client'

type ConfirmDeployment = (project: string, warnings: string[]) => Promise<boolean>

export async function runDev(request: ServerClient['request'], manager: Pick<DevManager, 'run'>,
  input: DevInput, confirmDeployment?: ConfirmDeployment) {
  const { taskId, planId, revision, action } = input
  async function current() {
    const plan = withLocalDev(dataDirectory(), await request('plan.show', { taskId }))
    if (!plan?.dev || plan.id !== planId || plan.revision !== revision) {
      throw new Error('최신 계획의 Dev 설정을 확인해 주세요.')
    }
    return plan
  }
  const plan = await current()
  const worktrees = new Set(plan.dev!.services.map(service => resolve(service.worktree)))
  if (!['inspect', 'deploy', 'verify', 'logs', 'manual'].includes(action)) throw new Error('알 수 없는 Dev 작업이에요.')
  async function checkReadiness() {
    const latest = await current()
    if (JSON.stringify(latest.dev) !== JSON.stringify(plan.dev)) throw new Error('Dev 설정이 변경됐어요. 다시 조회해 주세요.')
    if (action === 'manual' && !input.checked) return []
    const work = await request('work.show', { taskId })
    const blocker = devBlocker(latest, work)
    if (blocker) throw new Error(blocker)
    for (const group of plan.groups ?? []) {
      if (!group.repository || !group.worktree || !worktrees.has(resolve(group.worktree))) continue
      await requireIntegrated(plan, group)
    }
    return action === 'deploy' ? unpassedTests(latest, work) : []
  }

  // Approval applies only to the displayed results and this deployment attempt.
  let accepted: ReturnType<typeof unpassedTests> = []
  async function validate() {
    const warnings = await checkReadiness()
    if (warnings.some(w => !accepted.some(a => a.id === w.id && a.status === w.status && a.seq === w.seq))) {
      throw new Error('테스트 결과가 바뀌었어요. 다시 확인한 뒤 배포해 주세요.')
    }
  }
  if (action === 'deploy') {
    const warnings = await checkReadiness()
    if (warnings.length) {
      if (!confirmDeployment) throw new Error('테스트가 모두 통과하지 않아 배포 전 확인이 필요해요.')
      if (!await confirmDeployment(plan.dev!.project, warnings.map(w => w.label))) {
        const status = await manager.run(await current(), { taskId, planId, revision, action: 'inspect' })
        return { ...status, notice: '배포를 취소했어요.' }
      }
      accepted = warnings
      await validate()
    }
  } else if (action === 'verify' || action === 'manual') {
    await validate()
  }
  // Recheck after queueing and building, before Compose replaces a running service.
  return manager.run(plan, input, validate)
}
