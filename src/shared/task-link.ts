import { containsPane } from './layout'
import type { Methods } from './protocol'
import type { PaneLink, TaskCreate } from './types'

type Request = <M extends keyof Methods>(method: M, params: Methods[M][0]) => Promise<Methods[M][1]>

// Check the exact open pane, even on a compatible server predating linked creation.
export async function linkedTask(request: Request, link: PaneLink) {
  const { sessions, tabs } = await request('layout.snapshot', {})
  const session = sessions.find(s => s.id === link.sessionId && s.paneId === link.paneId)
  const tab = tabs.find(t => t.id === link.tabId)
  if (session?.processStatus !== 'running' || !tab?.pages.some(page => containsPane(page, link.paneId))) {
    throw new Error('Terminal closed or moved. Select the intended terminal again.')
  }
  return session.taskId
}

export async function linkTask(request: Request, link: PaneLink, taskId: string) {
  const existing = await linkedTask(request, link)
  if (existing === taskId && !link.agent) return
  if (existing && existing !== taskId) throw new Error('Terminal is already linked to another Task')
  await request('task.attach', { taskId, sessionId: link.sessionId, link })
  if (await linkedTask(request, link) !== taskId) throw new Error('Could not verify the Task link')
}

export async function createLinkedTask(request: Request, link: PaneLink, input: TaskCreate & { requestId?: string }) {
  if (await linkedTask(request, link)) throw new Error('Terminal is already linked. Reuse its Task or select a free terminal.')
  const task = await request('task.create', { ...input, link })
  try {
    // New servers link at creation. Older servers ignore the optional field.
    if (await linkedTask(request, link) !== task.id) await linkTask(request, link, task.id)
  } catch (error) {
    throw new Error(`Task ${task.id} was saved. Link unverified. Reuse this Task instead of creating another. ${(error as Error).message}`)
  }
  return task
}
