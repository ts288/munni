import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { internalPrompt } from '../shared/quick'
import { contextStyle, restoredContext, skillCatalog } from './skills'
import { claudeTrackingContext } from './requests'
import type { AgentStart, AgentSignal } from '../shared/types'
import { readInput, request } from './common'

// Only Claude quick terminals forward chat text. Codex hooks are identity and refresh signals.
export async function sessionStart(provider: AgentStart['provider'], input: NodeJS.ReadableStream) {
  let { MUNNI_SESSION_ID: sessionId, MUNNI_PANE_ID: paneId } = process.env
  const groupId = provider === 'codex' && process.env.MUNNI_CODEX_GROUP
  if (!groupId && (!sessionId || !paneId)) return
  const event = JSON.parse(await readInput(input))
  if (!event?.session_id || event.agent_id) return
  if (groupId) {
    // App Server hooks can precede thread/start or run without any pane IDs.
    // They never establish a binding. The verified launcher supplies context.
    if (process.env.CODEX_THREAD_ID && process.env.CODEX_THREAD_ID !== event.session_id) return
    if (event.hook_event_name === 'SessionStart' && event.source !== 'compact') return
    const pane = await request('agent.lookup', { provider, conversationId: event.session_id, groupId })
    if (!pane || (sessionId && sessionId !== pane.sessionId) || (paneId && paneId !== pane.paneId)) return
    if (event.hook_event_name === 'SessionStart') {
      const additionalContext = skillCatalog()
      if (additionalContext) return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }
      return
    }
    sessionId = pane.sessionId
    paneId = pane.paneId
  }
  if (!sessionId || !paneId) return
  const quick = provider === 'claude' && process.env.MUNNI_QUICK_SESSION === '1'
  const transcriptPath = quick && typeof event.transcript_path === 'string' ? event.transcript_path : undefined
  if (event.hook_event_name !== 'SessionStart') {
    let signal: AgentSignal
    switch (event.hook_event_name) {
      case 'UserPromptSubmit':
        if (provider !== 'claude') return
        signal = 'submit'
        break
      case 'PermissionRequest': signal = 'permission'; break
      case 'PreToolUse':
        if (provider !== 'claude' || event.tool_name !== 'AskUserQuestion') return
        signal = 'permission'
        break
      case 'Stop': signal = 'stop'; break
      case 'Interrupt':
      case 'StopFailure': signal = 'interrupt'; break
      default: return
    }
    // A missing integration must never interfere with a tool or approval.
    const turnId = typeof event.turn_id === 'string' && /^[\w.-]{1,160}$/.test(event.turn_id) ? event.turn_id : undefined
    const caller = { provider, sessionId, paneId, conversationId: event.session_id, turnId }
    const internal = typeof event.prompt === 'string' && internalPrompt(event.prompt)
    const message = signal === 'submit' && !internal ? event.prompt : signal === 'stop' ? event.last_assistant_message : undefined
    const quickText = quick && typeof message === 'string' ? message.slice(0, 100_000) : undefined
    const question = signal === 'permission' && event.tool_name === 'AskUserQuestion' ? true : undefined
    const recording = await request('agent.signal', {
      ...caller, signal, groupId: groupId || undefined, question, quickText, transcriptPath, internal,
    }).catch(() => undefined)
    if (signal !== 'submit' || !recording || typeof event.prompt !== 'string' || !event.prompt.trim()) return
    // Munni-generated hand-offs already have their own plan and activity records.
    if (internal) return
    const tracking = recording.ticket && claudeTrackingContext(recording.ticket)
    const context = recording.contextTask && 'On linked Task ' + recording.contextTask +
      ', immediately before replying record this direct exchange once with munni context turn TASK --question TEXT --answer TEXT. Include status questions. Skip automated messages, delegation, secrets and tool logs. Never import API history. ' + contextStyle
    const additionalContext = [tracking, context].filter(Boolean).join('\n')
    if (additionalContext) return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } }
    return
  }
  const source = event.source ?? 'startup'
  if (!['startup', 'resume', 'clear', 'compact', 'fork'].includes(source)) return
  const cwd = typeof event.cwd === 'string' ? event.cwd : undefined
  // Codex memory consolidation inherits the pane IDs and emits SessionStart
  // for a temporary thread. Binding it would detach the interactive worker.
  if (provider === 'codex' && (source === 'startup' || source === 'compact') && cwd && !event.transcript_path) {
    const home = process.env.CODEX_HOME || resolve(homedir(), '.codex')
    if (resolve(cwd) === resolve(home, 'memories')) return
  }
  const catalog = provider === 'codex' ? skillCatalog() : undefined
  const instructionsHash = catalog ? createHash('sha256').update(catalog).digest('hex') : undefined
  const result = await request('agent.bind', {
    instructionsHash,
    provider, sessionId, paneId, transcriptPath, conversationId: event.session_id, source, cwd,
  })
  if (result?.status === 'conflict') {
    return { systemMessage: 'Munni kept the Task already linked to this terminal. Resume this conversation in a free terminal to restore its Task.' }
  }
  const context: string[] = []
  if (catalog && result?.includeSkills) context.push(catalog)
  if (result?.status === 'restored') {
    context.push(restoredContext(result.taskId))
  }
  if (context.length) return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context.join('\n') } }
}
