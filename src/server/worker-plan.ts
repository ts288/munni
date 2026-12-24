import type { WorkerPlan } from '../shared/plan'

function value(raw: unknown, field: string) {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('Invalid worker ' + field)
  return raw.trim()
}

function entries(raw: unknown, field: string) {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('Expected worker ' + field + ' array')
  const result = raw.map(item => value(item, field))
  if (new Set(result).size !== result.length) throw new Error('Duplicate worker ' + field)
  return result
}

export function parseWorkers(raw: unknown, commitIds: Set<string>) {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('Expected workers array')
  const workers = new Map<string, WorkerPlan>()
  const assigned = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Expected worker object')
    for (const key of Object.keys(item)) {
      if (!['taskId', 'role', 'stage', 'branch', 'worktree', 'dependsOn', 'commitIds', 'files'].includes(key)) {
        throw new Error('Unsupported worker field: ' + key)
      }
    }
    const taskId = value(item.taskId, 'taskId')
    if (workers.has(taskId)) throw new Error('Duplicate worker ' + taskId)
    const worker: WorkerPlan = {
      taskId, role: value(item.role, 'role'),
      stage: item.stage === undefined ? undefined : value(item.stage, 'stage'),
      branch: item.branch === undefined ? undefined : value(item.branch, 'branch'),
      worktree: item.worktree === undefined ? undefined : value(item.worktree, 'worktree'),
      dependsOn: entries(item.dependsOn, 'dependsOn'), commitIds: entries(item.commitIds, 'commitIds'),
      files: entries(item.files, 'files'),
    }
    for (const id of worker.commitIds) {
      if (!commitIds.has(id)) throw new Error('Unknown worker commit ' + id)
      if (assigned.has(id)) throw new Error('Commit already assigned: ' + id)
      assigned.add(id)
    }
    workers.set(taskId, worker)
  }
  const done = new Set<string>()
  const visiting = new Set<string>()
  function visit(id: string) {
    if (done.has(id)) return
    const worker = workers.get(id)
    if (!worker) throw new Error('Unknown dependency ' + id)
    if (visiting.has(id)) throw new Error('Worker dependency cycle at ' + id)
    visiting.add(id)
    for (const dep of worker.dependsOn) visit(dep)
    visiting.delete(id)
    done.add(id)
  }
  for (const id of workers.keys()) visit(id)
  return [...workers.values()]
}
