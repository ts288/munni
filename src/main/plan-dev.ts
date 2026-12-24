import { requireIntegrated } from '../runtime/group-git'
import { withLocalDev } from '../runtime/dev-link'
import { dataDirectory } from '../runtime/paths'
import { devBlocker, type DevInput } from '../shared/dev'
import type { DevManager } from './dev'
import type { ServerClient } from './server-client'

export async function runDev(request: ServerClient['request'], manager: Pick<DevManager, 'run'>, input: DevInput) {
  const { taskId, planId, revision, action } = input
  async function current() {
    const plan = withLocalDev(dataDirectory(), await request('plan.show', { taskId }))
    if (!plan?.dev || plan.id !== planId || plan.revision !== revision || plan.status !== 'confirmed') {
      throw new Error('최신 확정 계획의 Dev 설정을 확인해 주세요.')
    }
    return plan
  }
  const plan = await current()
  if (!['inspect', 'deploy', 'verify', 'logs', 'manual'].includes(action)) throw new Error('알 수 없는 Dev 작업이에요.')
  async function validate() {
    const latest = await current()
    if (JSON.stringify(latest.dev) !== JSON.stringify(plan.dev)) throw new Error('Dev 설정이 변경됐어요. 다시 조회해 주세요.')
    if (action === 'manual' && !input.checked) return
    const blocker = devBlocker(plan, await request('work.show', { taskId }))
    if (blocker) throw new Error(blocker)
    for (const group of plan.groups ?? []) {
      if (!group.repository) continue
      await requireIntegrated(plan, group)
    }
  }
  if (action === 'deploy' || action === 'verify' || action === 'manual') await validate()
  // Recheck after queueing and building, before Compose replaces a running service.
  return manager.run(plan, input, validate)
}
