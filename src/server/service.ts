import { QuickChat } from './quick-chat'
import { createServer, type Socket } from 'node:net'
import { launchWorker } from './worker-launch'
import { constants, copyFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { buildVersion, readMessages, sendMessage } from '../runtime/socket'
import { protocolVersion, type Request, type ServerEvent } from '../shared/protocol'
import type { LayoutFocus } from '../shared/types'
import { Layout } from './layout'
import { AgentLinks } from './agent-links'
import { Workspaces } from './workspaces'
import { conversationKey, ConversationStore } from '../runtime/conversation-store'
import { saveLayout } from '../runtime/layout-store'
import { requestDevFix, requestReview, requestRevision, requestImplementation } from './plan-review'
import { PlanStore } from './plan-store'
import { SessionManager } from './session-manager'
import { WorkStore } from './work-store'
import { Inbox } from './inbox'
import { InboxStore } from './inbox-store'
import { TaskStore } from './task-store'
import { WorkerChoices } from '../runtime/worker-choices'
import { removeDevLink } from '../runtime/dev-link'

export function createTerminalServer(dataDirectory: string) {
  const info = { protocolVersion, buildVersion, pid: process.pid, startedAt: Date.now() }
  const clients = new Map<Socket, Set<string>>()
  const layoutViewers = new Set<Socket>()
  let stopping = false
  let inbox: Inbox
  const emit = (event: ServerEvent) => {
    if (!stopping) inbox?.changed(event)
    for (const [socket, attached] of clients) {
      if (event.event === 'session.output' && !attached.has(event.sessionId)) continue
      if (event.event === 'session.removed') attached.delete(event.sessionId)
      sendMessage(socket, event)
    }
  }
  let recoveryCopy: string | undefined
  function persistLayout() {
    try {
      // Never replace a partially loaded layout unless the original is recoverable.
      if (layout.incompleteRestore && !recoveryCopy) {
        const copy = join(dataDirectory, 'layout-recovery-' + randomUUID() + '.json')
        copyFileSync(join(dataDirectory, 'layout.json'), copy, constants.COPYFILE_EXCL)
        recoveryCopy = copy
        console.warn('Saved the original workspace layout at', copy)
      }
      saveLayout(dataDirectory, layout.snapshot(), (id, taskId) => agents.capture(id, taskId))
    } catch (error) { console.error('Could not save workspace layout', error) }
  }
  function layoutEvent(event: ServerEvent) {
    if (!stopping && (event.event === 'session.exited' || event.event === 'session.removed')) {
      quick.remove(event.sessionId)
    }
    // Shutdown also causes PTY exit callbacks. Keep the pre-shutdown layout.
    if (event.event === 'agent.state' || event.event === 'shell.state') {
      event.workspace = layout.workspaceName(event.paneId)
      if (event.event === 'agent.state' && /^[1-9]\d*$/.test(event.name)) {
        const taskId = sessions.info(event.sessionId).taskId
        if (taskId) event.name = layout.taskName(taskId)
      }
    }
    else if (!stopping && event.event !== 'session.output') persistLayout()
    emit(event)
  }
  const sessions = new SessionManager(layoutEvent, (id, target) => {
    if (stopping) return
    // Codex may also defer its resume hook until the next submission. The
    // writer lock and PTY have already been matched by CodexResume here.
    if (target) agents.restoreVerified(id, target)
    const { quick: isQuick, paneId } = sessions.info(id)
    if (!isQuick && !target) return
    const saved = sessions.quickResume(id)
    if (saved && !agents.caller(id)) agents.fromHook({ ...saved, sessionId: id, paneId, source: 'resume' })
    const agent = agents.caller(id)
    if (agent) quick.bind({ ...agent, paneId, sessionId: id, source: 'resume' })
  }, id => inbox.input(id))
  let agentTimer: NodeJS.Timeout | undefined
  function watchLayout(socket: Socket, watch: boolean) {
    if (watch) {
      layoutViewers.add(socket)
      if (!agentTimer) {
        agentTimer = setInterval(() => {
          if (sessions.refreshAgents()) {
            agents.prune()
            emit({ event: 'layout.changed' })
          }
        }, 500).unref()
      }
    } else if (layoutViewers.delete(socket) && !layoutViewers.size) {
      clearInterval(agentTimer)
      agentTimer = undefined
    }
  }

  function focus(target: LayoutFocus) {
    let requested = false
    for (const viewer of layoutViewers) {
      if (!viewer.destroyed) {
        sendMessage(viewer, { event: 'layout.focus', ...target })
        requested ||= !viewer.destroyed
      }
    }
    return requested
  }
  const tasks = new TaskStore(join(dataDirectory, 'tasks.json'))
  const plans = new PlanStore(join(dataDirectory, 'plans'), tasks, emit)
  const choices = new WorkerChoices(dataDirectory)
  const work = new WorkStore(join(dataDirectory, 'work'), tasks, plans, emit)
  function checkWorker(id: string) {
    const parent = tasks.get(id).parentTaskId
    if (parent && plans.show(parent)?.workers.some(w => w.taskId === id)) {
      throw new Error('Remove this worker and its references from the parent plan before moving or deleting the Task')
    }
  }
  const conversations = new ConversationStore(dataDirectory)
  const layout = new Layout(sessions, tasks, layoutEvent, dataDirectory, conversations, plans)
  const agents = new AgentLinks(sessions, layout, tasks, conversations, () => layoutEvent({ event: 'layout.changed' }))
  const quick = new QuickChat(sessions, layout, agents, sessionId => emit({ event: 'quick.changed', sessionId }))
  inbox = new Inbox(new InboxStore(join(dataDirectory, 'work', 'inbox.json')), tasks, sessions, agents)
  const workspaces = new Workspaces(dataDirectory, layout, sessions, tasks, agents, conversations)
  const server = createServer(socket => {
    const attached = new Set<string>()
    const composing = new Set<string>()
    function endComposition(id: string) {
      if (!composing.delete(id)) return
      sessions.composition(id, socket, false)
      if (!stopping && attached.has(id)) inbox.input(id)
    }
    clients.set(socket, attached)
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      composing.forEach(endComposition)
      clients.delete(socket)
      watchLayout(socket, false)
    })
    readMessages(socket, message => {
      const request = message as Request
      if (!request || !Number.isSafeInteger(request.id)) {
        socket.destroy()
        return
      }
      const respond = (result?: unknown) => sendMessage(socket, { id: request.id, ok: true, result })
      try {
        if (stopping) throw new Error('Terminal server is stopping')
        switch (request.method) {
          case 'session.list':
            agents.prune()
            return respond(sessions.list().map(session => {
              const agent = sessions.foreground(session.id)
              return agent ? { ...session, agentCwd: agents.directory(session.id, agent) } : session
            }))
          case 'session.create':
            return respond(layout.createSession(request.params))
          case 'layout.snapshot': {
            if (!layoutViewers.size) sessions.refreshAgents()
            if (request.params.watch !== undefined) watchLayout(socket, request.params.watch === true)
            if (request.params.watch === false) {
              composing.forEach(endComposition)
              attached.clear()
            }
            const snapshot = layout.snapshot()
            const pairing = request.params.watch === true ? agents.requests() : undefined
            for (const session of snapshot.sessions) {
              if (session.agent) {
                session.agentCwd = agents.directory(session.id, session.agent)
                session.conversationRef = agents.reference(session.id, session.agent)
                if (session.taskId && /^[1-9]\d*$/.test(session.name)) session.name = layout.taskName(session.taskId)
              }
            }
            const resumableTasks = request.params.watch ? conversations.resumableTasks() : undefined
            return respond({ ...snapshot, pairing, resumableTasks, incompleteRestore: request.params.watch && layout.incompleteRestore ? true : undefined })
          }
          case 'quick.create': {
            const { tabId, agent } = request.params
            if (agent !== 'codex' && agent !== 'claude') throw new Error('Invalid quick agent')
            return respond(layout.addPage(tabId, {}, undefined, { start: agent }))
          }
          case 'chat.read':
            if (sessions.refreshAgents(request.params.sessionId)) emit({ event: 'layout.changed' })
            return respond(quick.show(request.params, request.params.main === true, request.params.recover))
          case 'chat.send':
            sessions.refreshAgents(request.params.sessionId)
            quick.send(request.params, request.params.main === true)
            return respond()
          case 'chat.stop':
            sessions.refreshAgents(request.params.sessionId)
            quick.stop(request.params, request.params.main === true)
            return respond()
          case 'quick.show':
            if (sessions.refreshAgents(request.params.sessionId)) emit({ event: 'layout.changed' })
            return respond(quick.show(request.params))
          case 'quick.send':
            sessions.refreshAgents(request.params.sessionId)
            quick.send(request.params)
            return respond()
          case 'agent.lookup':
            return respond(agents.lookup(request.params))
          case 'agent.pair':
            return respond(agents.request(request.params))
          case 'agent.accept':
            return respond(agents.accept(request.params.link, request.params.code))
          case 'agent.seen':
            return respond(sessions.seen(request.params.sessionId, request.params.version))
          case 'agent.signal': {
            const { sessionId, paneId, signal } = request.params
            if (signal === 'submit' && request.params.provider !== 'claude') return respond()
            const link = agents.lookup(request.params)
            if (link?.sessionId === sessionId && link.paneId === paneId &&
                ['submit', 'permission', 'stop', 'interrupt'].includes(signal)) {
              sessions.agentSignal(sessionId, signal, request.params.question === true ? 'question' : undefined)
              quick.signal(request.params)
            }
            return respond()
          }
          case 'agent.bind': {
            const result = agents.fromHook(request.params)
            if (result?.status !== 'conflict') quick.bind(request.params)
            return respond(result)
          }
          case 'agent.remember': {
            const { taskId } = request.params
            tasks.get(taskId)
            const live = agents.lookup(request.params)
            if (live?.taskId && live.taskId !== taskId) throw new Error('Conversation is already linked to a different Task')
            agents.checkTarget(request.params, taskId)
            conversations.set(request.params, taskId, live?.tabId ?? null)
            if (live?.taskId === taskId) persistLayout()
            return respond()
          }
          case 'workspace.list':
            return respond(workspaces.list())
          case 'workspace.open':
            return respond(workspaces.open(request.params.taskId))
          case 'layout.openSession':
            return respond(workspaces.openSession(request.params.sessionId, request.params.tabId))
          case 'pane.list':
            return respond(layout.listPanes(request.params.tabId))
          case 'pane.current': {
            const bound = request.params.agent && agents.lookup(request.params.agent)
            if (bound && bound.sessionId !== request.params.sessionId) {
              throw new Error('Conversation and shell identify different terminals. Check the caller.')
            }
            const pane = layout.current(request.params.sessionId)
            if (request.params.agent && pane.taskId) agents.checkTarget(request.params.agent, pane.taskId)
            return respond(pane)
          }
          case 'layout.reconnectTask':
            return respond(workspaces.reconnectTask(request.params.taskId, request.params.tabId))
          case 'pane.split':
            return respond(layout.split(request.params))
          case 'pane.focus': {
            if (request.params.reopen === true) {
              const session = sessions.list().find(s => s.paneId === request.params.paneId)
              if (!session || session.processStatus !== 'running') return respond(false)
              workspaces.openSession(session.id)
            }
            return respond(focus(layout.focus(request.params)))
          }
          case 'tab.focus':
            return respond(focus(layout.focus(request.params)))
          case 'pane.close':
            workspaces.captureLast(request.params.paneId)
            return respond(layout.closePane(request.params.paneId))
          case 'tab.list':
            return respond(layout.listTabs(request.params.taskId))
          case 'tab.create':
            return respond(layout.createTab(request.params))
          case 'tab.addPage':
            return respond(layout.addPage(request.params.tabId, request.params))
          case 'page.rename':
            return respond(layout.renamePage(request.params, request.params.name))
          case 'page.close': {
            const { tabId, sessionIds } = request.params
            if (layout.snapshot().tabs.find(tab => tab.id === tabId)?.pages.length === 1) workspaces.capture(tabId)
            return respond(layout.closePage(request.params, sessionIds))
          }
          case 'tab.rename':
            return respond(layout.renameTab(request.params.tabId, request.params.name))
          case 'tab.close':
            workspaces.capture(request.params.tabId)
            return respond(layout.closeTab(request.params.tabId))
          case 'inbox.send':
            return respond(inbox.send(request.params, request.params.text, request.params.key))
          case 'inbox.read':
            return respond(inbox.read(request.params, request.params.unread, request.params.after))
          case 'inbox.ack':
            return respond(inbox.ack(request.params, request.params.ids))
          case 'inbox.wait':
            return inbox.wait(request.params, request.params.timeout, socket, respond,
              error => sendMessage(socket, { id: request.id, ok: false, error: error.message }))
          case 'work.show':
            return respond(work.show(request.params.taskId, request.params.since, request.params.before))
          case 'work.add': {
            const note = work.add(request.params)
            const { kind } = note
            const sessionId = kind === 'resolution' ? work.resolvedSession(note.resolves!) : note.sessionId
            if (sessionId && sessions.list().some(s => s.id === sessionId && s.taskId === note.taskId)) {
              // A turn's --action is a Context reminder. Only open requests outlive Stop.
              if (kind === 'question' || kind === 'approval') sessions.agentSignal(sessionId, 'request')
              else if (kind === 'resolution') sessions.agentSignal(sessionId, 'resolved')
            }
            return respond(note)
          }
          case 'work.evidence':
            return respond(work.evidence(request.params.taskId, request.params.seq))
          case 'test.record':
            return respond(work.record(request.params))
          case 'plan.devFix':
            return respond(requestDevFix(request.params, plans, tasks, sessions, dataDirectory))
          case 'plan.review':
            return respond(requestReview(request.params, plans, tasks, sessions))
          case 'plan.revise':
            return respond(requestRevision(request.params, plans, tasks, sessions))
          case 'plan.implement':
          case 'plan.implementAssigned':
            requestImplementation(request.params, plans, tasks, sessions)
            work.delivered(request.params)
            return respond()
          case 'plan.show':
            return respond(plans.show(request.params.taskId))
          case 'plan.dispatch':
          case 'plan.launch':
            return respond(launchWorker(request, { layout, agents, sessions, tasks, plans, choices }))
          case 'plan.tests':
            return respond(plans.show(request.params.taskId)?.tests ?? [])
          case 'plan.update': {
            const { taskId, plan, reason, link } = request.params
            const agent = link && agents.caller(link.sessionId, link, taskId)
            if (link) {
              layout.checkLink(link, taskId)
              if (sessions.info(link.sessionId).taskId !== taskId) throw new Error('Terminal no longer linked to the plan Task')
            }
            const before = plans.show(taskId)
            const saved = plans.update(taskId, plan, reason)
            if (before?.revision !== saved.revision) {
              const entry = saved.history.at(-1)!
              work.track(taskId, 'plan', [entry.reason, ...entry.changes].filter(Boolean).join(' · '), saved.revision)
            }
            if (link) {
              try { agents.remember(agent, link.sessionId, taskId) }
              catch (error) { throw new Error(`Plan revision ${saved.revision} was saved for Task ${taskId}, but remembering the conversation failed. ${(error as Error).message}`) }
            }
            return respond(saved)
          }
          case 'plan.confirmAssigned':
          case 'plan.confirm': {
            const { taskId, revision } = request.params
            const plan = request.method === 'plan.confirmAssigned'
              ? plans.confirm(taskId, revision, true, request.params.dependencies)
              : plans.confirm(taskId, revision)
            if (plan.revision !== revision) work.track(taskId, 'plan', 'Confirmed plan · Rev. ' + revision, plan.revision)
            return respond(plan)
          }
          case 'plan.phaseStatus': {
            const { taskId, phaseId, status, revision } = request.params
            const updated = plans.setPhaseStatus(taskId, phaseId, status, revision)
            if (revision !== updated.revision) work.track(taskId, 'plan', phaseId + ' · ' + status, updated.revision)
            return respond(updated)
          }
          case 'plan.commitStatus': {
            const { taskId, commitId, status, revision } = request.params
            const before = plans.show(taskId)
            const updated = plans.setProgress(taskId, commitId, status, revision)
            if (before?.revision !== updated.revision) {
              const owner = updated.workers.find(w => w.commitIds.includes(commitId))?.taskId ?? taskId
              work.track(owner, 'commit', commitId + ' · ' + status, updated.revision)
            }
            return respond(updated)
          }
          case 'task.list':
            return respond(tasks.list(request.params.projectId))
          case 'task.get':
            return respond(tasks.show(request.params.taskId))
          case 'task.show': {
            const { taskId } = request.params
            const task = tasks.show(taskId)
            return respond({
              task, children: tasks.list(task.projectId).filter(item => item.parentTaskId === taskId),
              sessions: sessions.list().filter(session => session.taskId === taskId),
            })
          }
          case 'task.create': {
            const { link, ...input } = request.params
            if (link) layout.checkLink(link)
            const agent = link && agents.caller(link.sessionId, link, null)
            const task = tasks.create(input)
            if (link) layout.assignTask(link.sessionId, task.id)
            work.track(task.id, 'task', 'Added · ' + task.title)
            emit({ event: 'task.changed' })
            if (link) {
              try { agents.remember(agent, link.sessionId, task.id) }
              catch (error) { throw new Error(`Task ${task.id} was created and linked, but remembering the conversation failed. ${(error as Error).message}`) }
            }
            return respond(task)
          }
          case 'task.update': {
            const { taskId, patch, revision } = request.params
            const before = tasks.show(taskId)
            if (patch.parentTaskId !== undefined && patch.parentTaskId !== before.parentTaskId) checkWorker(taskId)
            const task = tasks.update(taskId, patch, revision)
            const changes = (Object.keys(task) as (keyof typeof task)[])
              .filter(key => key !== 'updatedAt' && key !== 'revision' && before[key] !== task[key])
              .map(key => key + ' · ' + (before[key] ?? '—') + ' → ' + (task[key] ?? '—'))
            if (changes.length) work.track(taskId, 'task', changes.join(' / '))
            emit({ event: 'task.changed' })
            return respond(task)
          }
          case 'task.delete': {
            const { taskId } = request.params
            const linked = sessions.list().filter(session => session.taskId === taskId)
            if (linked.some(session => session.processStatus === 'running')) {
              throw new Error('Detach or move linked sessions before deleting this Task')
            }
            checkWorker(taskId)
            const task = tasks.get(taskId)
            tasks.delete(taskId)
            try { workspaces.remove(taskId) } catch (error) { console.error('Could not remove workspace record', error) }
            try { conversations.removeTask(taskId) } catch (error) { console.error('Could not remove conversation links', error) }
            if (task.parentTaskId) work.track(task.parentTaskId, 'task', 'Removed · ' + task.title)
            try { work.remove(taskId) } catch (error) { console.error('Could not remove Task history', error) }
            try { inbox.remove(taskId) } catch (error) { console.error('Could not remove Task reports', error) }
            // A failed cleanup cannot roll back the already committed Task deletion.
            try { plans.remove(taskId) } catch (error) { console.error('Could not remove Task plan', error) }
            try { removeDevLink(dataDirectory, taskId) } catch (error) { console.error('Could not remove Dev link', error) }
            try { choices.remove(taskId) } catch (error) { console.error('Could not remove worker choices', error) }
            for (const session of linked) layout.assignTask(session.id, undefined)
            emit({ event: 'task.changed' })
            return respond()
          }
          case 'task.attach':
          case 'task.detach': {
            const { taskId, sessionId } = request.params
            tasks.get(taskId)
            if (request.method === 'task.attach') {
              if (request.params.link) layout.checkLink({ ...request.params.link, sessionId }, taskId)
              const agent = agents.caller(sessionId, request.params.link, taskId)
              layout.assignTask(sessionId, taskId)
              agents.remember(agent, sessionId, taskId)
            } else {
              const agent = agents.caller(sessionId)
              layout.assignTask(sessionId, undefined, taskId)
              agents.remember(agent, sessionId, undefined)
            }
            emit({ event: 'task.changed' })
            return respond()
          }
          case 'session.rename':
            return respond(sessions.rename(request.params.sessionId, request.params.name))
          case 'session.read':
            return respond(sessions.read(request.params.sessionId))
          case 'session.attach': {
            const snapshot = sessions.attach(request.params.sessionId)
            attached.add(request.params.sessionId)
            return respond(snapshot)
          }
          case 'session.detach':
            endComposition(request.params.sessionId)
            attached.delete(request.params.sessionId)
            return respond()
          case 'session.composition': {
            const { sessionId, active } = request.params
            if (!attached.has(sessionId) || typeof active !== 'boolean') throw new Error('Invalid terminal composition')
            if (active) {
              composing.add(sessionId)
              sessions.composition(sessionId, socket, true)
            } else endComposition(sessionId)
            return respond()
          }
          case 'session.write': {
            const { sessionId, data, fromSessionId } = request.params
            if (fromSessionId && fromSessionId !== sessionId) {
              const target = sessions.info(sessionId).taskId
              let source = sessions.info(fromSessionId).taskId
              while (source && target) {
                source = tasks.get(source).parentTaskId ?? undefined
                if (source === target) throw new Error('Use munni inbox send to report to a parent Task. Do not type into its terminal.')
              }
            }
            sessions.write(sessionId, data)
            return respond()
          }
          case 'session.resize': {
            const { sessionId, cols, rows, width, height } = request.params
            return respond(sessions.resize(sessionId, cols, rows, width, height))
          }
          case 'session.kill':
            workspaces.captureLast(sessions.info(request.params.sessionId).paneId)
            return respond(layout.killSession(request.params.sessionId))
          case 'server.info':
            return respond(info)
          case 'server.stop':
            respond()
            return shutdown(socket)
          default:
            throw new Error('Unknown terminal server method')
        }
      } catch (error) {
        sendMessage(socket, {
          id: request.id, ok: false, error: error instanceof Error ? error.message : String(error),
        })
      }
    })
  })

  server.once('listening', () => quick.start())

  function shutdown(requester?: Socket) {
    if (stopping) return
    // Recheck foreground agents before terminating PTYs, including when
    // the desktop client has disconnected and its polling timer is off.
    agents.prune()
    stopping = true
    quick.dispose()
    inbox.stop()
    server.close()
    for (const socket of clients.keys()) {
      if (socket === requester) socket.end()
      else socket.destroy()
    }
    sessions.stop()
    setTimeout(() => {
      for (const socket of clients.keys()) socket.destroy()
    }, 1000).unref()
  }

  return { server, shutdown }
}
