import type { PlanContent, TestPlan } from './plan'

export function testLevel(test: TestPlan) {
  return test.level ?? (/^(integration|e2e|통합)(\b|\s|$)/i.test(test.type) ? 'integration' : 'unit')
}

export function testOwner(plan: PlanContent, test: TestPlan, owner: string) {
  if (testLevel(test) === 'integration') return owner
  return test.taskId ?? plan.workers.find(w => w.commitIds.includes(test.commitId ?? ''))?.taskId ?? owner
}
