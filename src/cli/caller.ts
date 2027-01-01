import type { AgentIdentity, CurrentPane, PaneLink } from '../shared/types'
import { request, UsageError } from './common'

export function agentIdentity(): AgentIdentity | undefined {
  const { CODEX_THREAD_ID, CLAUDE_CODE_SESSION_ID } = process.env
  if (CODEX_THREAD_ID && !CLAUDE_CODE_SESSION_ID) return { provider: 'codex', conversationId: CODEX_THREAD_ID }
  if (CLAUDE_CODE_SESSION_ID && !CODEX_THREAD_ID) return { provider: 'claude', conversationId: CLAUDE_CODE_SESSION_ID }
}

async function pairedPane(agent: AgentIdentity) {
  try {
    return await request('agent.lookup', agent)
  } catch (error) {
    if (error instanceof Error && error.message.includes('does not support this command')) return undefined
    throw error
  }
}

export async function activitySessionId() {
  if (process.env.MUNNI_SESSION_ID || process.env.MUNNI_PANE_ID) return (await currentPane()).sessionId
  const agent = agentIdentity()
  return agent ? (await pairedPane(agent))?.sessionId : undefined
}

export async function currentPane(): Promise<CurrentPane> {
  const { MUNNI_SESSION_ID: sessionId, MUNNI_PANE_ID: paneId } = process.env
  let pane: CurrentPane | null = null
  const agent = agentIdentity()
  const groupId = process.env.MUNNI_CODEX_GROUP
  if (groupId) {
    if (agent?.provider !== 'codex') throw new UsageError('Missing managed Codex identity.')
    pane = await request('agent.lookup', { ...agent, groupId })
    if (!pane || (sessionId && pane.sessionId !== sessionId))
      throw new UsageError('Codex conversation does not match this terminal.')
  } else if (sessionId) pane = await request('pane.current', { sessionId, agent })
  else if (paneId) {
    const match = (await request('pane.list', {})).find(p => p.paneId === paneId)
    if (match) pane = await request('pane.current', { sessionId: match.sessionId, agent })
  } else if (agent) {
    const paired = await pairedPane(agent)
    if (paired === undefined) throw new UsageError('This server predates conversation pairing. Use codex --no-daemon in the target pane or link an existing Task in Tree.')
    if (!paired) throw new UsageError('This conversation is not paired. Run munni pane pair --json and confirm the code in the intended Munni terminal.')
    pane = paired
  }
  if (!pane) throw new UsageError('Cannot identify this terminal. Open the intended terminal in Munni or link a saved Task in Tree. For Codex try codex --no-daemon.')
  if (paneId && pane.paneId !== paneId) throw new UsageError('Terminal identity mismatch. Check the caller before continuing.')
  return pane
}

export async function currentLink(): Promise<PaneLink> {
  const { tabId, paneId, sessionId } = await currentPane()
  if (!tabId) throw new UsageError('The calling terminal has no open workspace. Reopen its view before linking.')
  return { tabId, paneId, sessionId, agent: agentIdentity() }
}
