import { realpathSync } from 'node:fs'
import { workerDirectory } from '../runtime/group-git'
import type { Request } from '../shared/protocol'
import { execution, workerProfile } from '../shared/worker-execution'
import type { AgentLinks } from './agent-links'
import type { Layout } from './layout'
import type { PlanStore } from './plan-store'
import { workerPrompt } from './plan-review'
import type { SessionManager } from './session-manager'
import type { TaskStore } from './task-store'
import type { WorkerChoices } from '../runtime/worker-choices'

type WorkerRequest = Extract<Request, { method: 'plan.launch' | 'plan.dispatch' }>

export function launchWorker(request: WorkerRequest, { layout, agents, sessions, tasks, plans, choices }: {
  layout: Layout; agents: AgentLinks; sessions: SessionManager
  tasks: TaskStore; plans: PlanStore; choices: WorkerChoices
}) {
  const { taskId, workerId, link, revision } = request.params
  layout.checkLink(link, taskId)
  agents.caller(link.sessionId, link, taskId)
  if (sessions.info(link.sessionId).taskId !== taskId) throw new Error('Launch from the parent Task terminal')
  const plan = plans.show(taskId)
  if (!plan || plan.revision !== revision || plan.status !== 'confirmed') {
    throw new Error('Launch requires the current confirmed plan revision')
  }
  const worker = plan.workers.find(w => w.taskId === workerId)
  if (!worker || tasks.get(workerId).parentTaskId !== taskId) throw new Error('Unknown worker for this plan')
  const waiting = worker.dependsOn.map(id => tasks.get(id)).filter(task => task.status !== 'completed')
  if (waiting.length) throw new Error('선행 작업 완료 대기 · ' + waiting.map(task => task.title).join(', '))
  sessions.refreshAgents()
  agents.prune()
  const phase = plan.phases.find(p => p.taskId === workerId)
  const group = phase && plan.groups?.find(g => g.phaseIds.includes(phase.id))
  let cwd = worker.worktree
  if (group?.repository) {
    const prepared = workerDirectory(plan, group, phase!.id, tasks.get(workerId).workingDirectory)
    if (cwd && realpathSync(cwd) !== prepared) throw new Error('배정된 worktree를 확인하세요.')
    cwd = prepared
    if (request.method === 'plan.dispatch') {
      const id = request.params.sessionId
      const session = sessions.info(id)
      const agent = sessions.foreground(id)
      const directory = agent && agents.directory(id, agent)
      if (realpathSync(directory ?? session.initialCwd) !== cwd) {
        throw new Error('이 에이전트의 작업 폴더가 배정된 worktree와 달라요.')
      }
    }
  }
  if (request.method === 'plan.dispatch') {
    const { sessionId } = request.params
    sessions.sendReview(sessionId, workerId, workerPrompt(plan, workerId), 'worker')
    return { sessionId, revision }
  }
  const live = sessions.list().find(s => s.taskId === workerId && s.processStatus === 'running')
  if (live) throw new Error('Worker already has a running terminal: ' + live.id)
  const profile = execution(workerProfile(plan, workerId, choices.read(taskId)).selected)
  const pane = layout.addPage(link.tabId, { cwd }, { taskId: workerId, execution: profile })
  return { ...pane, ...profile }
}
