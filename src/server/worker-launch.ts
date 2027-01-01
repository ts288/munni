import { realpathSync } from 'node:fs'
import { groupGit, workerDirectory } from '../runtime/group-git'
import type { Plan } from '../shared/plan'
import type { Request } from '../shared/protocol'
import type { PaneInfo, PaneLink } from '../shared/types'
import { execution, workerProfile, type WorkerExecution } from '../shared/worker-execution'
import type { AgentLinks } from './agent-links'
import type { CodexSession } from './codex-runtime'
import type { Layout } from './layout'
import type { PlanStore } from './plan-store'
import { contentRevision, workerPrompt, type PlanRouting } from './plan-review'
import type { SessionManager } from './session-manager'
import type { TaskStore } from './task-store'
import type { WorkerChoices } from '../runtime/worker-choices'

type WorkerRequest = Extract<Request, { method: 'plan.launch' | 'plan.dispatch' }>
type Services = {
  layout: Layout; agents: AgentLinks; sessions: SessionManager; routing?: PlanRouting
  tasks: TaskStore; plans: PlanStore; choices: WorkerChoices
}
type Reservation = {
  pane: PaneInfo & WorkerExecution
  link: PaneLink
  main: CodexSession
  planId: string
  content: number
  cwd?: string
  threadId?: string
}
const reservations = new WeakMap<SessionManager, Map<string, Reservation>>()

function assignment(plan: Plan, workerId: string, tasks: TaskStore) {
  const worker = plan.workers.find(w => w.taskId === workerId)
  if (!worker || tasks.get(workerId).parentTaskId !== plan.taskId) throw new Error('Unknown worker for this plan')
  const waiting = worker.dependsOn.map(id => tasks.get(id)).filter(task =>
    task.status !== 'completed' || task.parentTaskId !== plan.taskId)
  if (waiting.length) throw new Error('선행 작업 완료 대기 · ' + waiting.map(task => task.title).join(', '))
  const phase = plan.phases.find(p => p.taskId === workerId)
  const group = phase && plan.groups?.find(g => g.phaseIds.includes(phase.id))
  let cwd = worker.worktree
  if (group?.repository) {
    const prepared = workerDirectory(plan, group, phase!.id, tasks.get(workerId).workingDirectory)
    if (cwd && realpathSync(cwd) !== prepared) throw new Error('배정된 worktree를 확인하세요.')
    cwd = prepared
  }
  return { cwd, group }
}

function parent(plan: Plan, link: PaneLink, { layout, agents, sessions, routing }: Services) {
  layout.checkLink(link, plan.taskId)
  agents.caller(link.sessionId, link, plan.taskId)
  if (sessions.info(link.sessionId).taskId !== plan.taskId) throw new Error('Launch from the parent Task terminal')
  if (routing) {
    const author = routing.author(plan)
    if (!author.ref && !author.sessionId && sessions.list().filter(s =>
        s.taskId === plan.taskId && sessions.foreground(s.id)).length > 1)
      throw new Error('Select the original main terminal in Tree before launching workers.')
    return routing.main(plan, link.sessionId)
  }
}

// Called by codex.launch before joining the parent's server. The launcher
// already checks its capability, pane, cwd, model and effort against the PTY.
export function workerOwner(services: Services, workerId: string, sessionId: string) {
  const { sessions, tasks, plans } = services
  const slot = reservations.get(sessions)?.get(workerId)
  const root = tasks.get(workerId).parentTaskId
  const saved = root && plans.show(root)
  const plan = saved && { ...saved, taskId: root! }
  if (!slot || slot.pane.sessionId !== sessionId || !plan || plan.status !== 'confirmed' ||
      slot.planId !== plan.id || (saved && saved.taskId && saved.taskId !== root) || slot.content !== contentRevision(plan) ||
      assignment(plan, workerId, tasks).cwd !== slot.cwd || parent(plan, slot.link, services) !== slot.main)
    throw new Error('Worker assignment changed before Codex started.')
  return slot.main
}

// Only for the failure of this fresh launch, before a thread has been bound.
export function cancelWorkerLaunch({ sessions, layout, agents }: Services, workerId: string, sessionId: string) {
  const slots = reservations.get(sessions)
  const slot = slots?.get(workerId)
  if (!slot || slot.pane.sessionId !== sessionId || slot.threadId || agents.caller(sessionId)) return
  const info = sessions.list().find(s => s.id === sessionId)
  if (info?.taskId !== workerId || info.paneId !== slot.pane.paneId) return
  slots!.delete(workerId)
  layout.killSession(sessionId)
}

function route(request: WorkerRequest, services: Services, plan: Plan, main?: CodexSession) {
  const { layout, agents, sessions, tasks, choices, plans, routing } = services
  const { taskId, workerId, link, revision } = request.params
  const { cwd } = assignment(plan, workerId, tasks)
  const live = sessions.list().filter(s => s.taskId === workerId && s.processStatus === 'running')
  const slots = reservations.get(sessions) ?? new Map<string, Reservation>()
  reservations.set(sessions, slots)
  const slot = slots.get(workerId)

  function verifyWorker(id: string) {
    const session = sessions.info(id)
    if (session.taskId !== workerId || session.processStatus !== 'running' || !layout.current(id).tabId)
      throw new Error('Select a live terminal for this worker.')
    const agent = sessions.foreground(id)
    const directory = agent && agents.directory(id, agent)
    if (cwd && realpathSync(directory ?? session.initialCwd) !== realpathSync(cwd))
      throw new Error('이 에이전트의 작업 폴더가 배정된 worktree와 달라요.')
    const worker = routing?.member(id, workerId)
    if (!main && !worker && !sessions.managedCodex(id)) return
    if (!main || !worker || worker.groupId !== main.groupId || worker.generation !== main.generation ||
        worker.threadId === main.threadId || (slot && (slot.pane.sessionId !== id ||
          (slot.threadId && slot.threadId !== worker.threadId))))
      throw new Error('Check the assigned worker conversation and execution group.')
    if (slot) slot.threadId = worker.threadId
    else if (agents.capture(id, workerId)?.agent.conversationId !== worker.threadId)
      throw new Error('Verify the restored worker conversation first.')
    return worker
  }

  if (request.method === 'plan.dispatch') {
    const { sessionId } = request.params
    const worker = verifyWorker(sessionId)
    const prompt = workerPrompt(plan, workerId)
    if (worker && routing) {
      return routing.deliver(plan, workerId, worker, prompt, () => {
        const latest = plans.show(taskId)
        if (!latest || latest.status !== 'confirmed' || latest.id !== plan.id ||
            contentRevision(latest) !== contentRevision(plan) || parent(latest, link, services) !== main ||
            assignment(latest, workerId, tasks).cwd !== cwd || verifyWorker(sessionId) !== worker)
          throw new Error('Check the current worker assignment.')
      }).then(turnId => ({ sessionId, revision, turnId }))
    }
    sessions.sendReview(sessionId, workerId, prompt, 'worker')
    return { sessionId, revision }
  }

  if (live.length) {
    if (main && live.length === 1 && slot && slot.pane.sessionId === live[0].id &&
        slot.planId === plan.id && slot.cwd === cwd && slot.pane.paneId === live[0].paneId) {
      const pane = layout.current(live[0].id)
      if (pane.tabId && (sessions.foreground(live[0].id) || slot.threadId)) verifyWorker(live[0].id)
      else if (!pane.tabId || slot.main !== main || slot.content !== contentRevision(plan))
        throw new Error('Check the pending worker launch.')
      return { ...slot.pane, tabId: pane.tabId, reused: true }
    }
    throw new Error('Worker already has a running terminal: ' + live[0].id)
  }
  const profile = execution(workerProfile(plan, workerId, choices.read(taskId)).selected)
  const pane = layout.addPage(link.tabId, { cwd }, { taskId: workerId, execution: profile })
  const result = { ...pane, ...profile }
  if (main) slots.set(workerId, { pane: result, main, link, planId: plan.id, content: contentRevision(plan), cwd })
  return result
}

export function launchWorker(request: WorkerRequest, services: Services) {
  const { sessions, agents, tasks, plans } = services
  const { taskId, workerId, link, revision } = request.params
  const saved = plans.show(taskId)
  const plan = saved && { ...saved, taskId }
  if (!plan || (saved?.taskId && saved.taskId !== taskId) || plan.revision !== revision || plan.status !== 'confirmed')
    throw new Error('Launch requires the current confirmed plan revision')
  sessions.refreshAgents()
  agents.prune()
  const main = parent(plan, link, services)
  const { group } = assignment(plan, workerId, tasks)
  if (!main || !group?.repository) return route(request, services, plan, main)
  // The worker marker alone does not establish ownership of the shared
  // integration checkout or the PR branch. Reuse the read-only group audit.
  const target = request.method === 'plan.dispatch' ? request.params.sessionId : undefined
  const lease = target && services.routing?.member(target, workerId)
  return groupGit(plan, group, 'status').then(status => {
    const latest = plans.show(taskId)
    if (target && (!lease || services.routing?.member(target, workerId) !== lease))
      throw new Error('The worker conversation changed during checkout verification.')
    if (!status.prepared || !latest || latest.id !== plan.id || latest.revision !== revision ||
        latest.status !== 'confirmed' || parent(latest, link, services) !== main)
      throw new Error('Check the current confirmed plan and prepared worktrees.')
    return route(request, services, latest, main)
  })
}
