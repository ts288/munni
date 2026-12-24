import { dataDirectory } from '../runtime/paths'
import { codexOwnsThread } from '../runtime/codex-writer'
import { ConversationStore, conversationKey } from '../runtime/conversation-store'
import { savedTerminal } from '../runtime/layout-store'
import { linkTask } from '../shared/task-link'
import { request } from './common'

// Recovery for an already running server that missed SessionStart. No
// terminal input, user-supplied conversation ID or guessed Task.
export async function recoverPane(sessionId: string) {
  const directory = dataDirectory()
  const { paneId, tabId, taskId } = await request('pane.current', { sessionId })
  if (!tabId || taskId) throw new Error('Select an open, unlinked terminal.')
  const saved = savedTerminal(directory, tabId, paneId)
  const agent = saved?.agent
  if (!saved?.taskId || agent?.provider !== 'codex' ||
      new ConversationStore(directory).get(conversationKey(agent))?.taskId !== saved.taskId) {
    throw new Error('No matching saved Codex conversation for this pane.')
  }
  const { sessions } = await request('layout.snapshot', {})
  const live = sessions.find(s => s.id === sessionId && s.paneId === paneId)
  if (live?.processStatus !== 'running' || live.agent !== 'codex' || !await codexOwnsThread(live.pid, agent.conversationId)) {
    throw new Error('Cannot confirm that the saved conversation is running in this terminal.')
  }
  await linkTask(request, { sessionId, paneId, tabId, agent }, saved.taskId)
  return request('pane.current', { sessionId })
}
