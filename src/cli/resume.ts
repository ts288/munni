import type { AgentStart, AgentSignal } from '../shared/types'
import { readInput, request } from './common'

// Hook input can include a transcript path. Pass only the conversation key
// and launch directory to the server. No prompt, transcript or shell commands.
export async function sessionStart(provider: AgentStart['provider'], input: NodeJS.ReadableStream) {
  const { MUNNI_SESSION_ID: sessionId, MUNNI_PANE_ID: paneId } = process.env
  if (!sessionId || !paneId) return
  const event = JSON.parse(await readInput(input))
  if (!event?.session_id || event.agent_id) return
  if (event.hook_event_name !== 'SessionStart') {
    let signal: AgentSignal
    switch (event.hook_event_name) {
      case 'UserPromptSubmit': signal = 'submit'; break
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
    const question = signal === 'permission' && event.tool_name === 'AskUserQuestion' ? true : undefined
    await request('agent.signal', { provider, sessionId, paneId, conversationId: event.session_id, signal, question }).catch(() => {})
    return
  }
  if (!['startup', 'resume', 'clear', 'compact', 'fork'].includes(event.source ?? 'startup')) return
  const result = await request('agent.bind', {
    provider, sessionId, paneId, conversationId: event.session_id, source: event.source ?? 'startup',
    cwd: typeof event.cwd === 'string' ? event.cwd : undefined,
  })
  if (result?.status === 'conflict') {
    return { systemMessage: 'Munni kept the Task already linked to this terminal. Resume this conversation in a free terminal to restore its Task.' }
  }
  if (result?.status !== 'restored') return
  const taskId = result.taskId
  return {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: `Munni restored Task ${taskId}. Before resuming assigned work, check munni context show ${taskId} --json for current decisions, plan revision, dependencies and tests. Verify the working directory before editing. Restoring a Task does not authorize work.`,
    },
  }
}
