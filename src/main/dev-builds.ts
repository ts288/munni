import { approvedTargets, pendingTargets, removeTargets, saveTargets, type DevTargets } from '../runtime/dev-targets'
import { IntegrationPending } from '../runtime/group-git'
import { devBlocker, unpassedTests, type DevInput } from '../shared/dev'
import type { Plan, PlanTarget } from '../shared/plan'
import type { DevManager } from './dev'
import { runDev } from './plan-dev'
import type { ServerClient } from './server-client'

// The desktop owns the build queue, independent of which Tree node is open.
// A delivery creates a durable job. Merely viewing or confirming a plan never runs code.
export class DevBuilds {
  private checking?: Promise<void>
  private dirty = false
  private pending: Set<string>
  private active = new Set<string>()
  // Two deliveries of one plan revision can discover different local services.
  private deliveries = new Map<string, symbol>()
  private timer?: NodeJS.Timeout

  constructor(private request: ServerClient['request'], private manager: DevManager,
    private changed: (plan: Plan) => void) {
    this.pending = new Set(pendingTargets(manager.dataDirectory))
  }

  async implement(input: PlanTarget) {
    const plan = await this.request('plan.show', { taskId: input.taskId })
    if (!plan || plan.id !== input.planId || plan.revision !== input.revision) throw new Error('최신 계획을 확인해 주세요.')
    const targets = await this.manager.discover(plan)
    await this.request('plan.implementAssigned', input)
    try {
      this.update(plan, targets)
      this.deliveries.set(plan.taskId, Symbol())
      this.schedule()
    } catch (error) {
      // The prompt was delivered. Do not ask the user to send it twice.
      console.error('Could not save Dev targets', error)
    }
  }

  private update(plan: Plan, targets: DevTargets) {
    saveTargets(this.manager.dataDirectory, targets)
    if (targets.build.state === 'waiting') this.pending.add(plan.taskId)
    else this.pending.delete(plan.taskId)
    this.changed(plan)
  }

  schedule() {
    if (this.timer || (!this.pending.size && !this.checking)) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.check().catch(console.error)
    }, 350)
    this.timer.unref()
  }

  check() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.dirty = true
    return this.checking ??= this.drain().finally(() => { this.checking = undefined })
  }

  private async drain() {
    const directory = this.manager.dataDirectory
    while (this.dirty) {
      this.dirty = false
      for (const taskId of [...this.pending]) {
        const delivery = this.deliveries.get(taskId)
        const plan = await this.request('plan.show', { taskId }).catch(() => undefined)
        if (plan === undefined || delivery !== this.deliveries.get(taskId)) continue
        const targets = plan && approvedTargets(directory, plan)
        if (!plan || !targets) {
          this.pending.delete(taskId)
          this.deliveries.delete(taskId)
          removeTargets(directory, taskId)
          continue
        }
        if (!['waiting', 'building'].includes(targets.build.state)) {
          this.pending.delete(taskId)
          continue
        }
        if (plan.status !== 'confirmed') continue
        const work = await this.request('work.show', { taskId }).catch(() => undefined)
        if (!work || delivery !== this.deliveries.get(taskId) || devBlocker(plan, work) || unpassedTests(plan, work).length) continue
        const input: DevInput = { taskId, planId: plan.id, revision: plan.revision, action: 'build' }
        await this.build(input, true).catch(() => { /* The retry action shows the failure in Tree. */ })
      }
    }
  }

  async build(input: DevInput, automatic = false) {
    const { taskId } = input
    const directory = this.manager.dataDirectory
    const delivery = this.deliveries.get(taskId)
    const current = () => delivery === this.deliveries.get(taskId)
    const plan = await this.request('plan.show', { taskId })
    if (!current() || !plan || plan.id !== input.planId || plan.revision !== input.revision) throw new Error('최신 계획을 확인해 주세요.')
    const targets = approvedTargets(directory, plan)
    if (this.active.has(taskId)) throw new Error('이 계획은 이미 빌드 중이에요.')
    const update = (state: DevTargets['build']['state'], message?: string) => {
      if (!current() || !targets || !approvedTargets(directory, plan)) return
      targets.build = { ...targets.build, state, message }
      this.update(plan, targets)
    }
    this.active.add(taskId)
    try {
      update('building')
      const status = await runDev(this.request, this.manager, input, undefined, automatic, current)
      update(status.prepared ? 'ready' : 'failed', status.services.find(s => s.failure)?.failure)
      return status
    } catch (error) {
      // Completing the last worker can precede the CLI's integration event.
      update(automatic && error instanceof IntegrationPending ? 'waiting' : 'failed', (error as Error).message)
      throw error
    } finally {
      this.active.delete(taskId)
    }
  }
}
