import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseDevPlan, type DevBuild, type DevPlan } from '../shared/dev'
import type { Plan } from '../shared/plan'
import { writeJson } from './json-file'

// Approval applies across assignment and progress revisions, but never across a plan edit.
export interface DevTargets {
  taskId: string
  planId: string
  content: number
  dev?: DevPlan
  build: DevBuild
}

const folder = (directory: string) => join(directory, 'dev-targets')
const file = (directory: string, taskId: string) => join(folder(directory), encodeURIComponent(taskId) + '.json')

export function saveTargets(directory: string, targets: DevTargets) {
  writeJson(file(directory, targets.taskId), targets)
}

export function removeTargets(directory: string, taskId: string) {
  rmSync(file(directory, taskId), { force: true })
}

export function pendingTargets(directory: string) {
  if (!existsSync(folder(directory))) return []
  return readdirSync(folder(directory)).filter(name => name.endsWith('.json')).flatMap(name => {
    // A damaged job must not prevent Electron from starting or block other jobs.
    try {
      const taskId = decodeURIComponent(name.slice(0, -5))
      const targets = read(directory, taskId)
      return targets?.dev && ['waiting', 'building'].includes(targets.build.state) ? [taskId] : []
    } catch { return [] }
  })
}

function read(directory: string, taskId: string): DevTargets | undefined {
  try {
    const target: DevTargets = JSON.parse(readFileSync(file(directory, taskId), 'utf8'))
    if (target?.taskId !== taskId || !target.planId || !Number.isSafeInteger(target.content) ||
        !Array.isArray(target.build?.manual) || !['waiting', 'building', 'ready', 'failed', 'manual'].includes(target.build.state)) {
      throw new Error('저장된 Dev 빌드 대상을 확인해 주세요.')
    }
    if (target.dev) target.dev = parseDevPlan(target.dev)
    return target
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export function approvedTargets(directory: string, plan: Plan) {
  const target = read(directory, plan.taskId)
  if (target && target.planId === plan.id && target.content === (plan.history?.at(-1)?.revision ?? 0)) return target
}
