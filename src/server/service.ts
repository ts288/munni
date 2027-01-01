import { workerDirectory } from '../runtime/group-git'
import { readCommit } from '../runtime/git-status'
import type { RegisterCommit, RequestCaller, RequestStart } from '../shared/requests'
import { QuickChat } from './quick-chat'
import { restoredContext, skillCatalog } from '../cli/skills'
import { CodexAppError } from '../runtime/codex-app'
import { CodexRuntime, type CodexSession } from './codex-runtime'
import { RequestStore } from './request-store'
import { createServer, type Socket } from 'node:net'
import { launchWorker } from './worker-launch'
import { constants, copyFileSync, realpathSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { buildVersion, readMessages, sendMessage } from '../runtime/socket'
import { protocolVersion, type CodexInvocation, type Request, type ServerEvent } from '../shared/protocol'
import type { Activity } from '../shared/work'
import type { AgentIdentity, LayoutFocus } from '../shared/types'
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

export function codexThreadParams(input: CodexInvocation, tabId: string, taskId?: string, groupMarker?: string) {
  const { sessionId, paneId, mode, threadId, cwd, model, effort, approval, sandbox, roots } = input
  return {
    ...(mode !== 'start' && { threadId }),
    cwd, model, approvalPolicy: approval, sandbox,
    ...(roots.length && { runtimeWorkspaceRoots: [cwd, ...roots] }),
    config: {
      model_reasoning_effort: effort,
      shell_environment_policy: { set: {
        MUNNI_SESSION_ID: sessionId, MUNNI_PANE_ID: paneId, MUNNI_TAB_ID: tabId, MUNNI_TASK_ID: taskId ?? '',
        ...(groupMarker && { MUNNI_CODEX_GROUP: groupMarker }),
      } },
    },
  }
}

export async function injectContext(runtime: CodexRuntime, member: CodexSession, text: string) {
  // 0.180.0 can only attach its TUI once the rollout exists. Persist the
  // actual Munni developer context without creating a dummy user turn.
  await runtime.request(member, 'thread/inject_items', {
    items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] }],
  })
}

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
  const requests = new RequestStore(join(dataDirectory, 'requests'), emit)
  // A saved group can be relaunched. Hooks must also belong to this server
  // generation, so a delayed Stop cannot finish a later resume of the same ID.
  const hookGroups = new Map<number, string>()
  let watchingCodex = false
  const codex = new CodexRuntime({
    onActive(active) {
      watchingCodex = active
      watchAgents()
    },
    onDisconnect({ sessionId, generation }) {
      hookGroups.delete(generation)
      if (stopping) return
      sessions.suspendCodex(sessionId)
      agents.prune()
      quick.remove(sessionId)
      emit({ event: 'quick.changed', sessionId })
    },
  })
  function releaseCodex(id: string, member = codex.session(id)) {
    if (!member) return
    void codex.release(member)
    if (!sessions.list().some(s => codex.session(s.id)?.generation === member.generation))
      hookGroups.delete(member.generation)
  }

  function matchesGroup(id: string, marker: string | undefined) {
    const member = codex.owner(id)
    return !!marker && !!member && hookGroups.get(member.generation) === marker
  }
  function observeActivity(activity: Activity) {
    try { requests.observe(activity) }
    catch (error) { console.error('Could not save request observation', error) }
    return activity
  }
  function endRequest(sessionId: string, interrupted = false) {
    try { requests.finish(sessionId, interrupted) }
    catch (error) { console.error('Could not save request status', error) }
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
    if (!stopping) {
      if (event.event === 'session.exited' || event.event === 'session.removed') {
        releaseCodex(event.sessionId)
        quick.remove(event.sessionId)
        endRequest(event.sessionId, true)
      }
      if (event.event === 'agent.state' && (event.state === 'done' || event.state === 'error')) {
        endRequest(event.sessionId, event.state === 'error')
      }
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
  }, (id, submitted) => {
    inbox.input(id)
    if (submitted) quick.input(id)
  }, paneId => {
    if (stopping) return
    try { workspaces.captureLast(paneId, true) }
    catch (error) { console.error('Could not save workspace history', error) }
  }, id => {
    if (stopping) return
    if (sessions.foreground(id) !== 'codex') releaseCodex(id)
    quick.remove(id)
    agents.prune()
    endRequest(id, true)
  })
  let agentTimer: NodeJS.Timeout | undefined
  function watchLayout(socket: Socket, watch: boolean) {
    if (watch) layoutViewers.add(socket)
    else layoutViewers.delete(socket)
    watchAgents()
  }

  function watchAgents() {
    // A managed CLI can exit back to its shell with no desktop connected.
    if (!stopping && (watchingCodex || layoutViewers.size)) {
      if (!agentTimer) {
        agentTimer = setInterval(() => {
          if (sessions.refreshAgents()) {
            agents.prune()
            emit({ event: 'layout.changed' })
          }
        }, 500).unref()
      }
    } else {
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
  const agents = new AgentLinks(sessions, layout, tasks, conversations, () => {
    for (const id of requests.activeSessions()) if (!sessions.foreground(id)) endRequest(id, true)
    layoutEvent({ event: 'layout.changed' })
  }, codex)
  const quick = new QuickChat(sessions, layout, agents, sessionId => emit({ event: 'quick.changed', sessionId }))
  inbox = new Inbox(new InboxStore(join(dataDirectory, 'work', 'inbox.json')), tasks, sessions, agents)
  const workspaces = new Workspaces(dataDirectory, layout, sessions, tasks, agents, conversations, requests)
  async function codexRequest(params: RequestCaller, start: RequestStart | undefined,
    agent: AgentIdentity, taskId: string | null) {
    const { sessionId, tabId, paneId } = params.link
    if (params.ticket !== undefined) throw new Error('Codex uses the current user turn')
    const board = requests.show(tabId)
    if (!board.enabled) {
      if (start) throw new Error('Request recording is off')
      return { enabled: false }
    }
    sessions.refreshAgents(sessionId)
    const turnId = await quick.recordingTurn(sessionId, agent.conversationId)
    // The PTY, Task or workspace may have changed during the App Server read.
    const current = agents.lookup(agent)
    if (!turnId || !current || current.sessionId !== sessionId || current.paneId !== paneId ||
        current.tabId !== tabId || current.taskId !== taskId || !requests.show(tabId).enabled) {
      throw new Error('No verified active user turn in a recording workspace')
    }
    if (!start) {
      const pending = requests.prepare(tabId, sessionId, agent, turnId)
      if (!pending) throw new Error('This turn is already recorded')
      return requests.list(sessionId, pending.ticket, taskId)
    }
    const ticket = requests.reviewedTicket(sessionId, turnId)
    if (!requests.owns(sessionId, agent, tabId)) throw new Error('Request does not belong to this conversation')
    const directory = agents.directory(sessionId, agent.provider) ?? current.initialCwd
    return requests.start({ ...start, ticket }, taskId, directory, agent.provider)
  }

  function commitSource(input: RegisterCommit) {
    const { link, requestId, taskId } = input
    const { sessionId, tabId } = link
    const agent = agents.caller(sessionId, link)
    const pane = agent && agents.lookup(agent)
    if (!agent || !pane || pane.sessionId !== sessionId || pane.tabId !== tabId || pane.paneId !== link.paneId ||
        (requestId !== undefined) === (taskId !== undefined) || typeof (requestId ?? taskId) !== 'string' || !(requestId ?? taskId)) {
      throw new Error('Invalid commit caller or owner')
    }
    requests.checkCommit(tabId, sessionId, requestId, pane.taskId)
    const cwd = agents.directory(sessionId, agent.provider) ?? pane.initialCwd
    const directories = [cwd]
    if (requestId) {
      if (!requests.owns(sessionId, agent, tabId)) throw new Error('This request belongs to another conversation')
      // A coordinator can work across the repositories in its own confirmed plan.
      const plan = pane.taskId && plans.show(pane.taskId)
      if (plan && plan.status === 'confirmed') {
        for (const group of plan.groups ?? []) if (group.repository) directories.push(group.repository)
      }
    } else {
      if (!taskId || pane.taskId !== taskId) throw new Error('Expected the assigned Task')
      const task = tasks.get(taskId)
      const plan = task.parentTaskId ? plans.show(task.parentTaskId) : null
      const worker = plan?.workers.find(w => w.taskId === taskId)
      const phase = plan?.phases.find(p => p.taskId === taskId)
      const group = plan?.groups?.find(g => phase && g.phaseIds.includes(phase.id))
      if (plan?.status !== 'confirmed' || !worker || !phase || !group?.repository ||
          workerDirectory(plan, group, phase.id, task.workingDirectory) !== realpathSync(cwd) ||
          (worker.worktree && realpathSync(worker.worktree) !== realpathSync(cwd))) {
        throw new Error('Expected a confirmed worker in its assigned worktree')
      }
    }
    return { directories, conversation: conversationKey(agent), taskId: pane.taskId }
  }

  async function registerCommit(input: RegisterCommit) {
    const source = commitSource(input)
    const commit = await readCommit(source.directories, input.worktreeId, input.sha)
    if (stopping || JSON.stringify(source) !== JSON.stringify(commitSource(input))) throw new Error('Commit caller changed')
    const owner = input.requestId ? { requestId: input.requestId } : { taskId: input.taskId! }
    return requests.register(input.link.tabId, input.link.sessionId, { ...commit, ...owner })
  }

  function workerOwner(taskId?: string) {
    const parent = taskId && tasks.get(taskId).parentTaskId
    const plan = parent && plans.show(parent)
    const worker = plan && plan.status === 'confirmed' && plan.workers.find(w => w.taskId === taskId)
    if (!parent || !worker || worker.dependsOn.some(id => tasks.get(id).status !== 'completed'))
      throw new Error('Worker assignment is no longer available.')
    const root = work.show(parent).nodes.find(node => node.id === parent)
    const ref = root?.mainRef
    const main = ref && sessions.list().find(s => s.taskId === parent && agents.reference(s.id, 'codex') === ref)
    const owner = main && codex.session(main.id)
    if (!owner || !owner.threadId) throw new Error('Open the original plan author’s Codex terminal first.')
    codex.bindTask(owner, parent)
    return owner
  }

  async function launchCodex(socket: Socket, input: CodexInvocation) {
    const { sessionId, paneId, purpose, mode, threadId, cwd, executable } = input
    const { taskId, tabId } = layout.current(sessionId)
    if (!tabId || (mode !== 'start' && (!threadId || !/^[a-f0-9-]{36}$/i.test(threadId))))
      throw new Error('Select a conversation and an open Munni terminal.')
    const lease = sessions.reserveCodex(input)
    let member: CodexSession | undefined
    const close = () => {
      socket.off('close', close)
      if (member) releaseCodex(sessionId, member)
      lease.close()
    }
    socket.once('close', close)
    try {
      if (mode === 'resume' && threadId) {
        const owner = codex.owner(threadId) ?? agents.lookup({ provider: 'codex', conversationId: threadId })
        if (owner) throw new Error('Conversation already open. Return to Munni terminal ' + owner.sessionId + '.')
      }
      const group = (mode === 'resume' && threadId && conversations.codexGroup(threadId)) || randomUUID()
      const marker = randomUUID()
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: input.path, MUNNI_CLI: join(__dirname, '../../../bin/munni'),
        TERM_PROGRAM: 'munni', MUNNI_CODEX_GROUP: marker }
      if (input.home) env.HOME = input.home
      if (input.codexHome) env.CODEX_HOME = input.codexHome
      else delete env.CODEX_HOME
      delete env.MUNNI_CODEX_LAUNCH
      delete env.MUNNI_CODEX_PURPOSE
      member = purpose === 'worker' ? codex.join(sessionId, workerOwner(taskId ?? undefined))
        : codex.start(sessionId, { executable, cwd, env }, group)
      if (!hookGroups.has(member.generation)) hookGroups.set(member.generation, marker)
      const remote = await member.ready
      const restore = sessions.restoring(sessionId)
      const saved = mode === 'resume' && threadId
        ? conversations.get(conversationKey({ provider: 'codex', conversationId: threadId })) : undefined
      const restored = saved && tasks.has(saved.taskId) ? saved.taskId : undefined
      if (restore && restored !== restore.taskId) throw new Error('The saved Task changed. Check the original terminal.')
      const independent = purpose !== 'worker' && (mode === 'fork' ||
        (mode === 'start' && taskId && conversations.forTask(taskId).length > 0))
      const params = codexThreadParams(input, tabId, restored ?? (independent ? undefined : taskId ?? undefined),
        hookGroups.get(member.generation))
      const opened = await codex.openThread(member, `thread/${mode}`, params)
      const id = opened.thread?.id
      if (!id || member.threadId !== id || (mode === 'fork' && threadId === id)) {
        throw new Error('Could not verify the selected Codex conversation.')
      }
      const agent = { provider: 'codex' as const, conversationId: id, sessionId, paneId, cwd,
        source: mode === 'start' ? 'startup' as const : mode }
      conversationKey(agent)
      const skills = skillCatalog() ?? 'You are running in a Munni terminal.'
      const hash = createHash('sha256').update(skills).digest('hex')
      // Forks inherit the original history. Mark the new ID as delivered
      // without appending a second copy of the same developer message.
      const history = mode === 'fork' && threadId ? { ...agent, conversationId: threadId } : agent
      const include = mode === 'start' || conversations.needsSkills(history, hash)
      const context = [include && skills, restored && restoredContext(restored)].filter(Boolean).join('\n')
      if (context) await injectContext(codex, member, context)
      const current = layout.current(sessionId)
      if (socket.destroyed || codex.session(sessionId) !== member || current.taskId !== taskId ||
          current.paneId !== paneId || current.tabId !== tabId || sessions.restoring(sessionId) !== restore)
        throw new Error('The calling terminal changed during launch.')
      lease.activate()
      if (independent && taskId) layout.assignTask(sessionId, undefined, taskId)
      agents.fromRuntime(member, agent)
      if (include || mode === 'fork') conversations.includeSkills(agent, hash, false)
      quick.bind(agent)
      return { remote, threadId: id }
    } catch (error) {
      close()
      throw error
    }
  }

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
          case 'codex.launch':
            return void launchCodex(socket, request.params).then(respond, error => sendMessage(socket, {
              id: request.id, ok: false, error: error instanceof Error && !(error instanceof CodexAppError)
                ? error.message : 'Could not open the Codex conversation. Check its original terminal.',
            }))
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
          case 'agent.lookup': {
            const { groupId, provider, conversationId } = request.params
            if (groupId !== undefined && (provider !== 'codex' || !matchesGroup(conversationId, groupId)))
              return respond(null)
            return respond(agents.lookup(request.params))
          }
          case 'agent.pair':
            return respond(agents.request(request.params))
          case 'agent.accept':
            return respond(agents.accept(request.params.link, request.params.code))
          case 'agent.seen':
            return respond(sessions.seen(request.params.sessionId, request.params.version))
          case 'agent.signal': {
            const { sessionId, paneId, signal } = request.params
            if (sessions.managedCodex(sessionId) && !matchesGroup(request.params.conversationId, request.params.groupId))
              return respond()
            if (signal === 'submit' && request.params.provider !== 'claude') return respond()
            const link = agents.lookup(request.params)
            if (link?.sessionId === sessionId && link.paneId === paneId &&
                ['submit', 'permission', 'stop', 'interrupt'].includes(signal)) {
              if (link.tabId && (signal === 'stop' || signal === 'interrupt')) {
                const { turnId } = request.params
                if (requests.stale(sessionId, turnId) || quick.ended(sessionId, turnId)) return respond()
                if (requests.owns(sessionId, request.params, link.tabId)) endRequest(sessionId, signal === 'interrupt')
              }
              sessions.agentSignal(sessionId, signal, request.params.question === true ? 'question' : undefined)
              quick.signal(request.params)
              if (signal === 'submit' && link.tabId) {
                if (request.params.internal) return respond()
                const ticket = requests.prepare(link.tabId, sessionId, request.params, request.params.turnId)
                return respond(link.taskId ? { ...ticket, contextTask: link.taskId } : ticket)
              }
            }
            return respond()
          }
          case 'agent.bind': {
            const agent = request.params
            if (sessions.managedCodex(agent.sessionId) ||
                (agent.provider === 'codex' && codex.owner(agent.conversationId))) return respond()
            const previous = agents.caller(agent.sessionId)
            const same = previous && conversationKey(previous) === conversationKey(agent) && agent.source !== 'clear'
            const result = agents.fromHook(agent)
            if (result?.status === 'conflict') {
              endRequest(agent.sessionId, true)
              quick.remove(agent.sessionId)
              return respond(result)
            }
            const bound = agents.lookup(agent)
            if (bound?.sessionId !== agent.sessionId || bound.paneId !== agent.paneId) return respond()
            if (!same || result?.status === 'restored') endRequest(agent.sessionId, true)
            quick.bind(agent)
            if (agent.provider === 'codex' && agent.instructionsHash) {
              const reset = agent.source === 'compact' || agent.source === 'clear'
              const includeSkills = conversations.includeSkills(agent, agent.instructionsHash, reset)
              return respond({ ...result, status: result?.status ?? 'bound', includeSkills })
            }
            return respond(result)
          }
          case 'commit.register':
            return void registerCommit(request.params).then(respond, error => sendMessage(socket, {
              id: request.id, ok: false, error: error instanceof Error ? error.message : 'Could not register commit',
            }))
          case 'requests.show':
          case 'requests.change': {
            const { tabId } = request.params
            if (!layout.listTabs().some(t => t.tabId === tabId)) throw new Error('Workspace no longer exists')
            return respond(request.method === 'requests.show' ? requests.show(tabId) : requests.change(request.params))
          }
          case 'requests.list':
          case 'requests.start':
          case 'requests.update': {
            const { link } = request.params
            const agent = agents.caller(link.sessionId, link)
            const pane = agent && agents.lookup(agent)
            if (!agent || !pane || pane.sessionId !== link.sessionId || pane.paneId !== link.paneId ||
                pane.tabId !== link.tabId) {
              throw new Error('Request does not belong to this conversation')
            }
            if (request.method !== 'requests.update' && agent.provider === 'codex') {
              const start = request.method === 'requests.start' ? request.params : undefined
              return void codexRequest(request.params, start, agent, pane.taskId).then(respond, error =>
                sendMessage(socket, { id: request.id, ok: false, error: error.message }))
            }
            if (!requests.owns(link.sessionId, agent, link.tabId)) throw new Error('Request does not belong to this conversation')
            if (request.method === 'requests.list') return respond(requests.list(link.sessionId, request.params.ticket ?? '', pane.taskId))
            if (request.method === 'requests.start') {
              const directory = agents.directory(link.sessionId, agent.provider) ?? pane.initialCwd
              return void requests.start(request.params, pane.taskId, directory, agent.provider).then(respond)
            }
            requests.update(link.sessionId, request.params.id, request.params, pane.taskId ?? undefined)
            return respond()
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
            if ((sessions.managedCodex(request.params.sessionId) && !bound) ||
                (bound && bound.sessionId !== request.params.sessionId)) {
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
            return respond(work.show(request.params.taskId, request.params.since, request.params.before, request.params.scope))
          case 'work.add': {
            const input = request.params
            const { taskId, link } = input
            let author
            if (link && (link.agent || agents.caller(link.sessionId))) {
              const agent = agents.caller(link.sessionId, link)
              const bound = agent && agents.lookup(agent)
              // Main may answer an assigned worker's question. A direct turn or
              // handoff must still come from the terminal linked to its own Task.
              const resolveChild = input.kind === 'resolution' && bound?.taskId === layout.rootTask(taskId)
              layout.checkLink(link, resolveChild ? bound?.taskId ?? undefined : taskId)
              if (!agent || bound?.sessionId !== link.sessionId || (!resolveChild && bound.taskId !== taskId) || link.sessionId !== input.sessionId ||
                  sessions.foreground(link.sessionId) !== agent.provider) throw new Error('Expected a verified conversation')
              const conversationRef = createHash('sha256').update(conversationKey(agent)).digest('hex')
              let main = false
              if (input.kind === 'outcome') {
                const current = work.show(taskId)
                const root = current.nodes.find(n => n.id === current.rootId)
                const receipt = root?.implementation
                // A newly opened terminal can be the only agent on a Task. Require
                // continuity with the actual delivery or this plan's author.
                const original = receipt?.conversationRef ?? root?.mainRef
                main = taskId === current.rootId && original === conversationRef &&
                  (!receipt || !!receipt.conversationRef || receipt.sessionId === link.sessionId)
              }
              author = { conversationRef, workspaceId: link.tabId, main }
            }
            const note = work.add(input, author)
            const { kind } = note
            const target = kind === 'resolution' ? work.resolvedRequest(note.resolves!) : note
            const sessionId = target?.sessionId
            if (sessionId && sessions.list().some(s => s.id === sessionId && s.taskId === note.taskId) &&
                (!target.conversationRef || target.conversationRef === agents.reference(sessionId, sessions.foreground(sessionId)))) {
              // A turn's --action is a Context reminder. Only open requests outlive Stop.
              if (kind === 'question' || kind === 'approval') sessions.agentSignal(sessionId, 'request')
              else if (kind === 'resolution') sessions.agentSignal(sessionId, 'resolved')
            }
            return respond(observeActivity(note))
          }
          case 'work.evidence':
            return respond(work.evidence(request.params.taskId, request.params.seq))
          case 'test.record':
            return respond(observeActivity(work.record(request.params)))
          case 'plan.devFix':
            return respond(requestDevFix(request.params, plans, tasks, sessions, dataDirectory))
          case 'plan.review':
            return respond(requestReview(request.params, plans, tasks, sessions))
          case 'plan.revise':
            return respond(requestRevision(request.params, plans, tasks, sessions))
          case 'plan.implement':
          case 'plan.implementAssigned':
            requestImplementation(request.params, plans, tasks, sessions)
            {
              const agent = agents.caller(request.params.sessionId)
              work.delivered(request.params, agent && createHash('sha256').update(conversationKey(agent)).digest('hex'))
            }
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
              work.track(taskId, 'plan', [entry.reason, ...entry.changes].filter(Boolean).join(' · '), saved.revision,
                agent && createHash('sha256').update(conversationKey(agent)).digest('hex'))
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
            const { link, requestId, ...input } = request.params
            if (link) layout.checkLink(link)
            const agent = link && agents.caller(link.sessionId, link, null)
            const task = tasks.create(input)
            if (link) layout.assignTask(link.sessionId, task.id)
            work.track(task.id, 'task', 'Added · ' + task.title)
            emit({ event: 'task.changed' })
            if (link) {
              try { requests.linkTask(link.tabId, link.sessionId, task.id, requestId) }
              catch (error) { console.error('Could not associate request with Task', error) }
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
            try { requests.removeTask(taskId) } catch (error) { console.error('Could not remove Task commit links', error) }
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
    clearInterval(agentTimer)
    void codex.stop()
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

  return { server, shutdown, codex }
}
