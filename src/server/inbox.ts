import type { Socket } from 'node:net'
import { maxWaitSeconds, type InboxCaller, type InboxPage } from '../shared/inbox'
import type { ServerEvent } from '../shared/protocol'
import type { AgentLinks } from './agent-links'
import { InboxStore } from './inbox-store'
import type { SessionManager } from './session-manager'
import type { TaskStore } from './task-store'

const quietMs = 3000

// A wait is a one-shot subscription on the caller's socket. Only the recipient
// can fetch the body. Neither the GUI event stream nor the wake contains it.
export class Inbox {
  private readonly subscribers = new Map<Socket, { taskId: string; deliver: () => void; cancel: () => void }>()
  private readonly pending: Set<string>
  private readonly timers = new Map<string, NodeJS.Timeout>()

  constructor(private readonly store: InboxStore, private readonly tasks: TaskStore,
    private readonly sessions: SessionManager, private readonly agents: AgentLinks) {
    this.pending = store.pendingTasks()
    for (const id of this.pending) this.schedule(id)
  }

  private caller(link: InboxCaller) {
    const { taskId, paneId, sessionId } = link
    const session = this.sessions.info(sessionId)
    if (!taskId || session.processStatus !== 'running' || session.taskId !== taskId || session.paneId !== paneId) {
      throw new Error('Inbox terminal or Task changed. Check munni pane current --json.')
    }
    this.agents.caller(sessionId, link, taskId)
    return this.tasks.get(taskId)
  }

  send(link: InboxCaller, text: string, key?: string) {
    const { id, parentTaskId } = this.caller(link)
    if (!parentTaskId) throw new Error('Only a child Task can report to its parent')
    const { message, created } = this.store.send({
      fromTaskId: id, fromSessionId: link.sessionId, toTaskId: parentTaskId, text, key,
    })
    if (created) {
      this.pending.add(parentTaskId)
      for (const sub of this.subscribers.values()) {
        if (sub.taskId === parentTaskId) sub.deliver()
      }
      this.schedule(parentTaskId)
    }
    return message
  }

  read(link: InboxCaller, unread?: boolean, after?: number) {
    const { id } = this.caller(link)
    const page = this.store.read(id, unread, after)
    // Fetching suppresses an outstanding nudge, but only ack consumes a report.
    if (!after && !page.more) this.cancelWake(id)
    return page
  }

  ack(link: InboxCaller, ids: number[]) {
    const { id } = this.caller(link)
    const result = this.store.ack(id, ids)
    if (!this.store.read(id, true).messages.length) this.cancelWake(id)
    return result
  }

  wait(link: InboxCaller, timeout: number, socket: Socket,
    respond: (page: InboxPage) => void, fail: (error: Error) => void) {
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > maxWaitSeconds) throw new Error('Invalid inbox timeout')
    if (this.subscribers.has(socket)) throw new Error('Already waiting on this connection')
    // No await between checking the durable backlog and registering the listener.
    const page = this.read(link, true)
    if (page.messages.length) return respond(page)
    const cancel = () => {
      clearTimeout(timer)
      socket.off('close', cancel)
      this.subscribers.delete(socket)
    }
    const deliver = () => {
      cancel()
      if (socket.destroyed || !socket.writable) return
      try {
        const result = this.read(link, true)
        respond(result.messages.length ? result : { ...result, timedOut: true })
      } catch (error) { fail(error as Error) }
    }
    const timer = setTimeout(deliver, timeout * 1000)
    this.subscribers.set(socket, { taskId: link.taskId, deliver, cancel })
    socket.once('close', cancel)
  }

  // Retry deferred wakes on changes to the destination, never by polling the
  // journal. All reports for a Task share a single pending wake.
  changed(event: ServerEvent) {
    if (!this.pending.size) return
    if (event.event === 'session.output' || event.event === 'agent.state') {
      const id = this.sessions.info(event.sessionId).taskId
      if (id) this.schedule(id)
    } else if (event.event === 'layout.changed' || event.event === 'task.changed' ||
        event.event === 'session.exited' || event.event === 'session.removed') {
      for (const id of this.pending) this.schedule(id)
    }
  }

  input(sessionId: string) {
    const id = this.sessions.info(sessionId).taskId
    if (!id || !this.pending.has(id)) return
    clearTimeout(this.timers.get(id))
    this.timers.delete(id)
    this.schedule(id)
  }

  private schedule(id: string) {
    if (!this.pending.has(id) || this.timers.has(id)) return
    const timer = setTimeout(() => {
      this.timers.delete(id)
      let result
      try {
        if (!this.store.read(id, true).messages.length) return this.cancelWake(id)
        result = this.sessions.wakeInbox(id)
      } catch (error) { console.error('Could not notify inbox recipient', error) }
      // Without a GUI poller the final, stable frame needs another observation.
      if (result === 'settling') this.schedule(id)
      if (result === 'sent') this.cancelWake(id)
    }, quietMs)
    this.timers.set(id, timer.unref())
  }

  private cancelWake(id: string) {
    this.pending.delete(id)
    clearTimeout(this.timers.get(id))
    this.timers.delete(id)
  }

  remove(taskId: string) {
    this.cancelWake(taskId)
    this.store.remove(taskId)
  }

  stop() {
    for (const sub of this.subscribers.values()) sub.cancel()
    for (const id of this.pending) this.cancelWake(id)
  }
}
