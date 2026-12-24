import type { Phase, Plan } from './plan'

export const workerModels = {
  'gpt-6.3-astra': '6.3 Astra',
  'gpt-6.2-astra': '6.2 Astra',
  'gpt-6.2-sol': '6.2 Sol',
} as const
export const workerEfforts = { medium: 'Medium', high: 'High', xhigh: 'Extra high' } as const

export interface WorkerExecution {
  model: keyof typeof workerModels
  effort: keyof typeof workerEfforts
}
export interface Recommendation extends WorkerExecution { reason: string }
export type Choices = Record<string, WorkerExecution>

export function execution(value: unknown): WorkerExecution {
  const choice = value as WorkerExecution
  if (typeof choice?.model !== 'string' || !Object.hasOwn(workerModels, choice.model) ||
      typeof choice.effort !== 'string' || !Object.hasOwn(workerEfforts, choice.effort)) {
    throw new Error('Unsupported Codex worker model or reasoning effort')
  }
  return { model: choice.model, effort: choice.effort }
}

// A planned phase exists before it has a child Task. Keep that key when the
// worker is assigned. Older plans may have workers without a phase.
export function workerProfile(plan: Plan | undefined | null, nodeId: string, choices: Choices = {}) {
  const phases = plan?.phases.filter(p => p.taskId === nodeId || 'phase/' + p.id === nodeId) ?? []
  const worker = plan?.workers.find(w => w.taskId === nodeId)
  const keys = [...phases.map(p => 'phase/' + p.id), 'task/' + nodeId]
  const key = keys.find(k => choices[k]) ?? keys[0]
  const commits = new Set([...phases.flatMap(p => p.commitIds ?? []), ...(worker?.commitIds ?? [])])
  const tests = new Set(phases.flatMap(p => p.testIds ?? []))
  const proposed = phases.find(p => p.execution)?.execution
  const recommendation = proposed ?? recommend(phases, commits.size, tests.size, worker?.role)
  const override = choices[key]
  return { key, recommendation, override, selected: override ?? recommendation }
}

// Old plans have no agent recommendation. Prefer a conservative default when
// scope is unknown, and reserve extra reasoning for interacting constraints.
function recommend(phases: Phase[], commits: number, tests: number, role = ''): Recommendation {
  const scope = [role, ...phases.map(p => [p.title, p.summary || p.implementation].join(' '))].join(' ')
  const risk = /동시성|경쟁 상태|롤백|권한|마이그레이션|트랜잭션|데이터 손실|race condition|concurren|rollback|migration|permission|transaction/i.test(scope)
  const complex = commits >= 3 || tests >= 5 || phases.length > 1
  if (risk || complex) {
    const intensive = (risk && complex) || (commits >= 3 && tests >= 5)
    return { model: 'gpt-6.3-astra', effort: intensive ? 'xhigh' : 'high',
      reason: risk ? '상태 전환이나 데이터 보호에 주의가 필요해요.' :
        phases.length > 1 ? '여러 단계의 변경을 함께 확인해야 해요.' :
          `커밋 ${commits}개와 테스트 ${tests}개에 걸친 변경을 함께 확인해야 해요.` }
  }
  if (commits <= 1 && tests <= 2 && !phases.some(p => p.pipeline) &&
      /문구|오탈자|오타|색상|글꼴|스타일|typo|copy edit|css only/i.test(scope)) {
    return { model: 'gpt-6.2-sol', effort: 'medium', reason: '수정 범위가 좁은 표현 변경이에요.' }
  }
  return { model: 'gpt-6.2-astra', effort: 'high', reason: '한 작업의 구현과 예외 처리를 함께 확인하는 기본 설정이에요.' }
}
