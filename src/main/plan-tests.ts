import type { TestRemoval } from '../shared/plan'
import type { ServerClient } from './server-client'

// A worker sees only its assignment. Edit the complete plan on its owner,
// using the same revision check, history and notifications as plan update.
export async function removePlanTest(request: ServerClient['request'], input: TestRemoval) {
  const { taskId, planId, revision, testId } = input
  const plan = await request('plan.show', { taskId })
  if (!plan || plan.id !== planId || plan.revision !== revision) {
    throw new Error('계획이 변경됐어요. 최신 계획을 확인한 뒤 다시 삭제해 주세요.')
  }
  if (!plan.tests.some(test => test.id === testId)) throw new Error('계획에 없는 테스트예요.')
  plan.tests = plan.tests.filter(test => test.id !== testId)
  for (const phase of plan.phases) {
    if (phase.testIds) phase.testIds = phase.testIds.filter(id => id !== testId)
  }
  for (const pr of plan.prs) {
    for (const commit of pr.commits) commit.testIds = commit.testIds.filter(id => id !== testId)
  }
  await request('plan.update', { taskId, plan, reason: '사용자가 계획에서 테스트 삭제 · ' + testId })
}
