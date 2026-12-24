import { realpathSync } from 'node:fs'
import { sep } from 'node:path'
import { groupGit, requireIntegrated } from '../runtime/group-git'
import { request, UsageError } from './common'

export async function runGroupGit(taskId: string, groupId: string, action: string, revision: number, allowPush: boolean) {
  if (action !== 'status' && action !== 'prepare' && action !== 'merge' &&
      action !== 'integrate' && action !== 'publish' && action !== 'cleanup') throw new UsageError('See munni plan git --help')
  if (action === 'publish' && !allowPush) throw new UsageError('원격 PR 생성을 승인한 뒤 --allow-push를 지정하세요.')
  const plan = await request('plan.show', { taskId })
  if (!plan || plan.revision !== revision || plan.status !== 'confirmed') throw new UsageError('최신 확정 계획을 확인하세요.')
  const group = plan.groups?.find(g => g.id === groupId)
  if (!group?.repository) throw new UsageError('로컬 저장소가 지정된 작업을 선택하세요.')
  if (action === 'status') return groupGit(plan, group, action)
  if (action === 'publish' && !group.prId) throw new UsageError('게시할 PR을 계획에서 먼저 지정하세요.')
  const work = await request('work.show', { taskId })
  const assigned = group.phaseIds.map(id => {
    const phase = plan.phases.find(p => p.id === id)!
    const worker = plan.workers.find(w => w.taskId === phase.taskId)
    const task = work.nodes.find(n => n.id === phase.taskId)
    if (!worker || !task || task.parentTaskId !== taskId) throw new UsageError('먼저 confirm --assign으로 담당자를 배정하세요.')
    return { phase, worker, task }
  })
  const dependencies = new Set<string>()
  for (const { phase, task, worker } of assigned) {
    for (const id of worker.dependsOn) {
      if (assigned.some(entry => entry.task.id === id)) continue
      dependencies.add(id)
      if (!work.nodes.some(n => n.id === id && n.status === 'completed')) throw new UsageError('선행 작업 완료 대기 · ' + phase.title)
    }
    if (action === 'prepare' || (action === 'merge' && phase.id === group.mergePhaseId)) continue
    if (task.status !== 'completed') throw new UsageError('작업 완료 대기 · ' + phase.title)
    if (work.checks.some(c => c.taskId === task.id && c.planTaskId === taskId && c.status !== 'passed')) {
      throw new UsageError('담당 테스트 통과 대기 · ' + phase.title)
    }
  }
  if (action === 'merge' && !group.mergePhaseId) throw new UsageError('이 작업에는 병합 단계가 없어요.')
  if (action === 'prepare') {
    const parents = plan.phases.filter(p => p.taskId && dependencies.has(p.taskId))
    for (const parent of plan.groups ?? []) {
      if (parent.repository && parents.some(p => parent.phaseIds.includes(p.id))) await requireIntegrated(plan, parent)
    }
  }
  const status = action === 'prepare' || action === 'cleanup' ? await groupGit(plan, group, 'status') : undefined
  const paths = status?.agents
  const live = paths ? (await request('session.list', undefined)).filter(s => s.processStatus === 'running') : []
  if (paths) for (const { phase, worker, task } of assigned) {
    const target = paths[phase.id]
    if (action === 'cleanup' && phase.id === group.mergePhaseId) continue
    if (worker.worktree && worker.worktree !== target.worktree || worker.branch && worker.branch !== target.branch) {
      throw new UsageError('계획에 고정된 worktree 또는 브랜치가 자동 배정과 달라요. ' + phase.title)
    }
    if (action === 'prepare' && task.workingDirectory === target.worktree) continue
    const inUse = live.some(s => s.taskId === task.id || [s.agentCwd, s.initialCwd].some(path => {
      if (!path) return false
      try { path = realpathSync(path) } catch { /* A removed checkout may still have a session. */ }
      return path === target.worktree || path.startsWith(target.worktree + sep)
    }))
    if (inUse) throw new UsageError('작업 폴더를 사용하는 터미널이 열려 있어요. ' + phase.title)
  }
  const current = await request('plan.show', { taskId })
  if (current?.id !== plan.id || current.revision !== revision) throw new UsageError('계획이 변경됐어요. 다시 확인하세요.')
  const result = await groupGit(plan, group, action)
  if (action === 'prepare' || action === 'cleanup') {
    for (const { phase, task } of assigned) {
      if (action === 'cleanup') {
        // Git may already have succeeded before an earlier task.update failed.
        if (!result.removed?.includes(phase.id) && !status?.workers?.[phase.id]?.removed) continue
        if (task.workingDirectory !== result.agents[phase.id].worktree) continue
      }
      const workingDirectory = action === 'prepare' ? result.agents[phase.id].worktree : null
      if (workingDirectory !== task.workingDirectory) {
        await request('task.update', { taskId: task.id, revision: task.revision, patch: { workingDirectory } })
      }
    }
  }
  const kind = result.changed ? 'change' : 'progress'
  await request('work.add', { taskId, kind, summary: [group.title, action, result.branch,
    result.head, result.prUrl].filter(Boolean).join(' · ').slice(0, 1500) })
  return result
}
