import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatSource, QuickTarget } from '../shared/quick'
import { validText, workStage, type Fact } from '../shared/context-recovery'
import type { ServerClient } from './server-client'

export function instruction() {
  try {
    return readFileSync(join(__dirname, '../../../skills/munni-context-recovery/SKILL.md'), 'utf8')
      .split('---\n')
      .at(-1)
      ?.trim()
  } catch {
    return undefined
  }
}

export async function evidence(client: Pick<ServerClient, 'request'>, target: QuickTarget, source: ChatSource) {
  const { taskId, conversationRef } = source
  const work = taskId
    ? await client.request('work.show', {
        taskId,
        scope: conversationRef ? { workspaceId: target.tabId, conversationRef } : undefined,
      })
    : undefined
  const node = work?.nodes.find((n) => n.id === taskId)
  if (taskId && !node) throw new Error('Task changed')
  const plan = node && (await client.request('plan.show', { taskId: node.planTaskId }))
  const stage = workStage(work, plan)
  const latest = work && (work.conversations ?? work.events).findLast((e) => e.taskId === taskId && e.kind === 'turn')
  const ownPlanning = plan
    ? plan.taskId === taskId
    : latest?.planning &&
      latest.conversationRef === conversationRef &&
      latest.workspaceId === target.tabId &&
      taskId === work?.rootId
  const facts: Fact[] = []
  let direct = false
  const answers = source.messages.filter((m) => m.confirmed && m.turnId).slice(-4)
  for (const answer of answers) {
    const question = source.messages
      .filter((m) => m.turnId === answer.turnId && m.role === 'user')
      .map((m) => m.text)
      .join('\n')
    if (validText(question, 3000) && validText(answer.text, 8000)) {
      if (answer.turnId === source.complete?.turnId) direct = true
      facts.push({ id: 't' + (facts.length + 1), question, answer: answer.text })
    }
  }
  const records =
    work?.events
      .filter(
        (e) =>
          conversationRef &&
          e.conversationRef === conversationRef &&
          e.taskId === taskId &&
          e.workspaceId === target.tabId &&
          ['decision', 'resolution', 'change', 'question', 'approval', 'progress'].includes(e.kind)
      )
      .slice(-5) ?? []
  if (direct && stage === 'planning')
    for (const e of records) {
      if (validText(e.summary, 1500)) facts.push({ id: 'r' + e.seq, answer: e.summary })
    }
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        target.tabId,
        target.paneId,
        target.sessionId,
        source.conversation,
        source.complete,
        taskId,
        work?.rootId,
        stage,
        plan?.id,
        plan?.history.at(-1)?.revision,
        facts,
        records.map((e) => e.seq),
        latest?.seq,
        work?.checks.filter((c) => c.taskId === taskId).map((c) => [c.id, c.status, c.last?.seq]),
      ])
    )
    .digest('hex')
  return { facts, stage, key, planning: direct && stage === 'planning' && !!node && !!ownPlanning }
}
