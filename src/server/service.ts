import { workerDirectory } from '../runtime/group-git'
import { readCommit } from '../runtime/git-status'
import type { RegisterCommit, RequestCaller, RequestStart } from '../shared/requests'
import { QuickChat } from './quick-chat'
import { restoredContext, skillCatalog } from '../cli/skills'
import { CodexAppError } from '../runtime/codex-app'
import { CodexRuntime, type CodexSession } from './codex-runtime'
import { CodexRequests } from './codex-requests'
import { RequestStore } from './request-store'
import { createServer, type Socket } from 'node:net'
import { bindWorkerLaunch, cancelWorkerLaunch, launchWorker, workerOwner } from './worker-launch'
import { constants, copyFileSync, lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { buildVersion, readMessages, sendMessage } from '../runtime/socket'
import { writeJson } from '../runtime/json-file'
import type { CodexEvent } from '../runtime/codex-live'
import { desktopMethods, protocolVersion, type CodexInvocation, type Request, type ServerEvent } from '../shared/protocol'
import { workStage } from '../shared/context-recovery'
import type { Activity } from '../shared/work'
import type { AgentIdentity, LayoutFocus, PaneLink } from '../shared/types'
import { Layout } from './layout'
import { AgentLinks } from './agent-links'
import { Workspaces } from './workspaces'
import { conversationKey, ConversationStore } from '../runtime/conversation-store'
import { saveLayout } from '../runtime/layout-store'
import { PlanRouting, requestDevFix, requestReview, requestRevision, requestImplementation } from './plan-review'
import { PlanStore } from './plan-store'
import type { Plan } from '../shared/plan'
import { SessionClosures } from './session-close'
import { SessionManager } from './session-manager'
import { DiscussionStore } from './discussion-store'
import { WorkStore } from './work-store'
import { WorkerReports } from './worker-reports'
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
  const desktopKey = randomUUID()
  const shellKey = randomUUID()
  const desktops = new Set<Socket>()
  const clients = new Map<Socket, Set<string>>()
  const layoutViewers = new Set<Socket>()
  let stopping = false
  let closures: SessionClosures
  let reports: WorkerReports
  let invalidateCompletions: (() => void) | undefined
  const emit = (event: ServerEvent) => {
    if (event.event === 'task.changed' || event.event === 'plan.changed' || event.event === 'work.changed')
      invalidateCompletions?.()
    if (!stopping) reports?.changed(event)
    for (const [socket, attached] of clients) {
      if (!desktops.has(socket)) continue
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
    const reviewed = closures?.releasing(id)
    const released = codex.release(member, reviewed)
    if (reviewed) reviewed.released = released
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
  const layoutPath = join(dataDirectory, 'layout.json')
  function layoutStamp() {
    try {
      const file = lstatSync(layoutPath, { bigint: true, throwIfNoEntry: false })
      if (!file) return null
      if (!file.isFile()) return undefined
      // Detect atomic replacement as well as edits to the same file.
      return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':')
    } catch { return undefined }
  }
  let savedLayout = layoutStamp()
  let recoveryCopy: string | undefined
  function persistLayout() {
    try {
      // Never replace a partially loaded layout unless the original is recoverable.
      if (layout.incompleteRestore && !recoveryCopy) {
        const copy = join(dataDirectory, 'layout-recovery-' + randomUUID() + '.json')
        copyFileSync(layoutPath, copy, constants.COPYFILE_EXCL)
        recoveryCopy = copy
        console.warn('Saved the original workspace layout at', copy)
      }
      saveLayout(dataDirectory, layout.snapshot(), (id, taskId) => agents.capture(id, taskId))
      savedLayout = layoutStamp()
    } catch (error) { console.error('Could not save workspace layout', error) }
  }
  function layoutEvent(event: ServerEvent) {
    if (!stopping) {
      if (event.event === 'session.exited' || event.event === 'session.removed') {
        closures?.forget(event.sessionId)
        releaseCodex(event.sessionId)
        quick.remove(event.sessionId)
        endRequest(event.sessionId, true)
      }
      if (event.event === 'agent.state' && !sessions.managedCodex(event.sessionId) && (event.state === 'done' || event.state === 'error')) {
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
    reports.input(id)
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
  }, sendManagedReview)

  async function sendManagedReview(id: string, taskId: string, prompt: string) {
    const plan = plans.show(taskId)
    const member = plan && routing.main(plan, id)
    if (!member) throw new Error('Check the original plan conversation.')
    const turn = await routing.start(member, prompt)
    if (!turn || routing.main(plan, id) !== member)
      throw new Error('Check delivery in the original conversation.')
  }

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
  const discussions = new DiscussionStore(join(dataDirectory, 'context'))
  const plans = new PlanStore(join(dataDirectory, 'plans'), tasks, emit, discussions)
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
  const routing = new PlanRouting(plans, work, sessions, agents, codex)
  invalidateCompletions = () => routing.invalidateCompletions()
  const services = { layout, agents, sessions, tasks, plans, choices, routing, discussions }

  function discussionCaller(taskId: string, link?: PaneLink, groupId?: string) {
    if (!link?.agent) throw new Error('Use the linked root conversation for this discussion.')
    layout.checkLink(link, taskId)
    const pane = agents.lookup(link.agent)
    if (tasks.get(taskId).parentTaskId || !pane || pane.sessionId !== link.sessionId || pane.taskId !== taskId)
      throw new Error('Use the linked root conversation for this discussion.')
    agents.checkControl({ ...link, taskId, groupId }, link.sessionId, matchesGroup, () => false, false)
    return { sessionId: link.sessionId, ref: createHash('sha256').update(conversationKey(link.agent)).digest('hex') }
  }
  const changed = (sessionId: string) => emit({ event: 'quick.changed', sessionId })
  function refreshOwners(plan: Plan) {
    routing.refreshOwners(plan)
    for (const session of sessions.list()) if (session.taskId === plan.taskId) changed(session.id)
  }
  const interactions = new CodexRequests(codex, (viewer, owner) => {
    try {
      const { name, paneId, taskId, processStatus } = sessions.info(owner.sessionId)
      if (viewer === owner) {
        if (processStatus !== 'running' || sessions.codexSuspended(owner.sessionId) ||
            agents.caller(owner.sessionId)?.conversationId !== owner.threadId) return
      } else if (!routing.owns(viewer, owner)) return
      return { name: taskId ? layout.taskName(taskId) : name, paneId }
    } catch {
      // Closed, reassigned or ambiguous terminals cannot delegate a decision.
      return
    }
  }, (owner, reason) => {
    if (reason === 'turn') {
      // The worker already receives its own turn events. Only the plan
      // author's chat needs to refresh its completion label.
      try {
        const grant = routing.workerOwner(owner)
        const main = grant && codex.owner(grant.mainThreadId)
        if (main?.generation === owner.generation && main.groupId === owner.groupId) changed(main.sessionId)
      } catch { /* The worker is no longer assigned to this terminal. */ }
      return
    }
    emit({ event: 'layout.changed' })
    for (const { id } of sessions.list()) {
      const viewer = codex.session(id)
      if (viewer?.generation === owner.generation && viewer.groupId === owner.groupId) changed(id)
    }
  }, owner => {
    // The pending question itself can put the worker in waiting. This
    // guard is specific to its reply, separate from free-form chat sends.
    return ['ready', 'running', 'waiting', 'done', 'error'].includes(sessions.quickState(owner.sessionId, 'codex', true))
  })
  closures = new SessionClosures(layout, sessions, agents, work, interactions, matchesGroup)
  const quick = new QuickChat(sessions, layout, agents, changed, codex, interactions,
    (member, taskId) => routing.completedWorkers(member, taskId))
  const inbox = new InboxStore(join(dataDirectory, 'work', 'inbox.json'))
  reports = new WorkerReports(inbox, sessions, routing)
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

  function liveEvent(member: CodexSession, event: CodexEvent) {
    if (event.id === undefined && !['turn/started', 'turn/completed', 'serverRequest/resolved',
      'item/started', 'item/completed', 'item/fileChange/patchUpdated'].includes(event.method)) return
    const { sessionId, threadId } = member
    if (stopping || !threadId || codex.session(sessionId) !== member || codex.owner(threadId) !== member ||
        sessions.codexSuspended(sessionId) || agents.caller(sessionId)?.conversationId !== threadId) return
    interactions.receive(member, event)
    if (event.method === 'item/tool/requestUserInput' && event.params.isBlocking === false) return
    const ended = sessions.codexEvent(sessionId, event)
    if (ended && !requests.stale(sessionId, ended.turnId)) endRequest(sessionId, ended.interrupted)
  }

  async function launchCodex(socket: Socket, input: CodexInvocation) {
    const { sessionId, paneId, purpose, mode, threadId, cwd, executable } = input
    const { taskId, tabId } = layout.current(sessionId)
    if (!tabId || (mode !== 'start' && (!threadId || !/^[a-f0-9-]{36}$/i.test(threadId))))
      throw new Error('Select a conversation and an open Munni terminal.')
    const inherited = (purpose === 'direct' || purpose === 'quick') && layout.inheritsTask(sessionId)
    const lease = sessions.reserveCodex(input)
    let bound = false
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
      if (purpose === 'worker' && !taskId) throw new Error('Missing worker assignment.')
      const parent = purpose === 'worker' && taskId ? workerOwner(services, taskId, sessionId) : undefined
      member = parent ? codex.join(sessionId, parent)
        : codex.start(sessionId, { executable, cwd, env }, group)
      if (!hookGroups.has(member.generation)) hookGroups.set(member.generation, marker)
      // A resume can replay outstanding requests before the open response.
      const opening = member
      const early: CodexEvent[] = []
      codex.subscribe(opening, event => {
        if (bound) liveEvent(opening, event)
        else early.push(event)
      })
      const remote = await member.ready
      const restore = sessions.restoring(sessionId)
      const saved = mode === 'resume' && threadId
        ? conversations.get(conversationKey({ provider: 'codex', conversationId: threadId })) : undefined
      const restored = saved && tasks.has(saved.taskId) ? saved.taskId : undefined
      if (restore && restored !== restore.taskId) throw new Error('The saved Task changed. Check the original terminal.')
      const independent = purpose !== 'worker' && (inherited || mode === 'fork' ||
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
      if (parent && (!taskId || workerOwner(services, taskId, sessionId) !== parent))
        throw new Error('Worker assignment changed during launch.')
      if (saved?.mainConversationId && restored) {
        const root = layout.rootTask(restored)
        if (!root || conversations.codexGroup(id) !== member.groupId)
          throw new Error('The saved worker group changed.')
        codex.bindTask(member, root)
      }
      lease.activate()
      if (independent && taskId) layout.assignTask(sessionId, undefined, taskId)
      agents.fromRuntime(member, agent)
      if (parent?.threadId && taskId) {
        bindWorkerLaunch(sessions, taskId, member)
        routing.bindWorker(member, taskId, parent.threadId)
      } else if (saved?.mainConversationId) {
        const root = codex.task(member)
        const plan = root && plans.show(root)
        if (plan) refreshOwners(plan)
      }
      bound = true
      if (include || mode === 'fork') conversations.includeSkills(agent, hash, false)
      quick.bind(agent)
      const turns = (opened.thread as { turns?: { id: string; status: string }[] }).turns
      const active = turns?.at(-1)
      if (active?.status === 'inProgress')
        liveEvent(member, { method: 'turn/started', params: { threadId: id, turn: active } })
      for (const event of early) liveEvent(member, event)
      early.length = 0
      return { remote, threadId: id }
    } catch (error) {
      close()
      if (!bound && purpose === 'worker' && taskId && !stopping)
        cancelWorkerLaunch(services, taskId, sessionId)
      throw error
    }
  }

  const server = createServer(socket => {
    const attached = new Set<string>()
    const composing = new Set<string>()
    function endComposition(id: string) {
      if (!composing.delete(id)) return
      sessions.composition(id, socket, false)
      if (!stopping && attached.has(id)) reports.input(id)
    }
    clients.set(socket, attached)
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      composing.forEach(endComposition)
      desktops.delete(socket)
      clients.delete(socket)
      watchLayout(socket, false)
    })
    let initialized = false
    let launcher = false
    readMessages(socket, message => {
      const request = message as Request
      if (!request || !Number.isSafeInteger(request.id)) {
        socket.destroy()
        return
      }
      const respond = (result?: unknown) => sendMessage(socket, { id: request.id, ok: true, result })
      const fail = (error: unknown) => sendMessage(socket, {
        id: request.id, ok: false, error: error instanceof Error ? error.message : String(error),
      })
      const complete = (result: unknown) => { void Promise.resolve(result).then(respond, fail) }
      try {
        if (stopping) throw new Error('Terminal server is stopping')
        if (request.method === 'server.info' && request.params !== undefined) {
          if (initialized || request.params?.desktop !== desktopKey) throw new Error('Invalid desktop connection.')
          desktops.add(socket)
        }
        initialized = true
        const desktop = desktops.has(socket)
        if (launcher || (desktop && (request.method === 'codex.launch' || request.method === 'server.stop')) ||
            (!desktop && (desktopMethods.has(request.method) ||
              (request.method === 'layout.snapshot' && request.params.watch))))
          throw new Error('Command unavailable on this connection.')
        let worker: CodexSession | undefined
        if (request.method === 'session.read' || request.method === 'session.write' ||
            request.method === 'session.rename' || request.method === 'session.kill') {
          const { sessionId, source, fromSessionId } = request.params
          const standalone = !source && !fromSessionId && request.params.shellKey === shellKey &&
            sessions.externalShell(sessionId)
          if ((!desktop && !standalone) || source !== undefined || fromSessionId !== undefined) {
            if (!source || !fromSessionId || fromSessionId !== source.sessionId)
              throw new Error('Verify the calling terminal before controlling a session.')
            worker = agents.checkControl(source, sessionId, matchesGroup,
              (main, worker) => routing.owns(main, worker), request.method === 'session.write')
          }
        }
        switch (request.method) {
          case 'codex.launch':
            launcher = true
            return void launchCodex(socket, request.params).then(respond, error => sendMessage(socket, {
              id: request.id, ok: false, error: error instanceof Error && !(error instanceof CodexAppError)
                ? error.message : 'Could not open the Codex conversation. Check its original terminal.',
            }))
          case 'session.inspect':
            return respond(closures.inspect(request.params.source))
          case 'session.close':
            return complete(closures.close(request.params))
          case 'session.list':
            agents.prune()
            return respond(sessions.list().map(session => {
              const agent = sessions.foreground(session.id)
              return agent ? { ...session, agentCwd: agents.directory(session.id, agent) } : session
            }))
          case 'session.create': {
            const { shellKey: key, ...options } = request.params
            const session = layout.createSession(options)
            if (key === shellKey && !options.taskId) sessions.registerExternalShell(session.id)
            return respond(session)
          }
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
                if (session.agent === 'codex' && !session.agentWait) {
                  session.agentWait = interactions.pendingWait(session.id)
                }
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
            return complete(quick.send(request.params, request.params.main === true))
          case 'chat.stop':
            sessions.refreshAgents(request.params.sessionId)
            return complete(quick.stop(request.params, request.params.main === true))
          case 'chat.respond':
            sessions.refreshAgents(request.params.sessionId)
            return complete(quick.respond(request.params, request.params.main === true))
          case 'chat.requestPane':
            return respond(quick.requestPane(request.params, request.params.main === true))
          case 'quick.show':
            if (sessions.refreshAgents(request.params.sessionId)) emit({ event: 'layout.changed' })
            return respond(quick.show(request.params))
          case 'quick.send':
            sessions.refreshAgents(request.params.sessionId)
            return complete(quick.send(request.params))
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
            if (sessions.managedCodex(sessionId)) {
              // The runtime owns managed turn completion, including interrupts.
              if (matchesGroup(request.params.conversationId, request.params.groupId) &&
                  agents.lookup(request.params)?.sessionId === sessionId) quick.signal(request.params)
              return respond()
            }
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
          case 'plan.report': {
            const { agent, groupId } = request.params
            if (agent?.provider !== 'codex' || !matchesGroup(agent.conversationId, groupId))
              throw new Error('Report from the assigned managed Codex worker.')
            const receipt = reports.submit(request.params)
            if (receipt.created) emit({ event: 'work.changed', taskId: request.params.taskId })
            return respond(receipt)
          }
          case 'work.discuss': {
            const { taskId, link, groupId, revision, edit } = request.params
            discussionCaller(taskId, link, groupId)
            const saved = discussions.update(taskId, tasks.show(taskId).effectiveWorkingDirectory, revision, edit)
            emit({ event: 'work.changed', taskId })
            return respond(saved)
          }
          case 'work.show': {
            const { taskId, since, before, scope } = request.params
            const view = work.show(taskId, since, before, scope)
            try { view.discussion = discussions.show(view.rootId) }
            catch { view.discussionError = '저장된 논의 파일을 확인해 주세요. 기존 작업 기록은 계속 볼 수 있습니다.' }
            const root = view.nodes.find(n => n.id === view.rootId)
            const owner = root?.mainRef ?? root?.implementation?.conversationRef
            if (desktop && root && owner && !scope) {
              const latest = inbox.latestReports(root.id, owner)
              const sinceContent = plans.show(root.id)?.history.at(-1)?.at ?? 0
              for (const n of view.nodes) {
                const report = n.worker && latest.get(n.id)
                if (report && report.at >= sinceContent) n.report = report
              }
            }
            return respond(view)
          }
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
                const discussion = discussions.show(taskId)
                if (discussion) {
                  if (input.reason === undefined || input.usage === undefined || input.remaining === undefined)
                    throw new Error('Include --reason with verification, --usage and --remaining for a discussion outcome.')
                  // A reused worker may still be marked complete from the previous plan.
                  if (workStage({ ...current, discussion }, plans.show(taskId)) === 'confirmed')
                    throw new Error('This plan version is still waiting for implementation.')
                }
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
            return complete(requestDevFix(request.params, plans, tasks, sessions, dataDirectory))
          case 'plan.review':
            return complete(requestReview(request.params, plans, tasks, sessions))
          case 'plan.revise':
            return complete(requestRevision(request.params, plans, tasks, sessions))
          case 'plan.implement':
          case 'plan.implementAssigned': {
            const target = request.params
            const member = codex.session(target.sessionId)
            const ref = agents.reference(target.sessionId, sessions.foreground(target.sessionId))
            const accepted = requestImplementation(target, plans, tasks, sessions, routing)
            return complete(Promise.resolve(accepted).then(() => {
              if (stopping || codex.session(target.sessionId) !== member ||
                  agents.reference(target.sessionId, sessions.foreground(target.sessionId)) !== ref)
                throw new Error('The implementation recipient changed.')
              work.delivered(target, ref)
            }))
          }
          case 'plan.show':
            return respond(plans.show(request.params.taskId))
          case 'plan.dispatch':
          case 'plan.launch': {
            const { link } = request.params
            if (sessions.managedCodex(link.sessionId) && !link.agent)
              throw new Error('Verify the calling plan author.')
            return complete(launchWorker(request, services))
          }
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
              refreshOwners(saved)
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
            let execution
            if (request.method === 'plan.confirmAssigned' && discussions.has(taskId)) {
              const caller = discussionCaller(taskId, request.params.link, request.params.groupId)
              const current = plans.show(taskId)
              if (!current) throw new Error('Check the current plan before assigning workers.')
              const author = routing.author(current)
              if ((author.ref && author.ref !== caller.ref) || (author.sessionId && author.sessionId !== caller.sessionId))
                throw new Error('Request implementation from the original plan author.')
              if (!author.delivered) execution = caller
            }
            const plan = request.method === 'plan.confirmAssigned'
              ? plans.confirm(taskId, revision, true, request.params.dependencies)
              : plans.confirm(taskId, revision)
            if (plan.revision !== revision) {
              refreshOwners(plan)
              work.track(taskId, 'plan', 'Confirmed plan · Rev. ' + revision, plan.revision)
            }
            if (execution) work.assigned({ taskId, planId: plan.id, revision: plan.revision, sessionId: execution.sessionId }, execution.ref)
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
            if (patch.parentTaskId !== undefined && patch.parentTaskId !== before.parentTaskId) {
              checkWorker(taskId)
              if (!before.parentTaskId && discussions.has(taskId))
                throw new Error('Keep this Task at the root to preserve its discussion and plan history.')
            }
            const task = tasks.update(taskId, patch, revision)
            const changes = (Object.keys(task) as (keyof typeof task)[])
              .filter(key => key !== 'updatedAt' && key !== 'completedAt' && key !== 'revision' && before[key] !== task[key])
              .map(key => key + ' · ' + (before[key] ?? '—') + ' → ' + (task[key] ?? '—'))
            if (changes.length) work.track(taskId, 'task', changes.join(' / '), undefined, undefined, before.status !== task.status)
            emit({ event: 'task.changed' })
            if (task.parentTaskId && (before.status === 'completed' || task.status === 'completed')) {
              for (const session of sessions.list()) if (session.taskId === task.parentTaskId) changed(session.id)
            }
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
            try { discussions.remove(taskId) } catch (error) { console.error('Could not remove Task discussion', error) }
            try { reports.remove(taskId) } catch (error) { console.error('Could not remove Task reports', error) }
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
            const { sessionId, data } = request.params
            if (worker) {
              // Only an explicitly submitted message may steer a worker.
              // Raw keys could answer a permission dialog or hit the next turn.
              const pane = layout.current(sessionId)
              if (!pane.tabId || typeof data !== 'string' || !data.endsWith('\r'))
                throw new Error('Submit one complete follow-up or open the original terminal.')
              const target = { sessionId, paneId: pane.paneId, tabId: pane.tabId }
              const { conversation, state, steerVersion } = quick.show(target, true, false, 'worker')
              if (state === 'running' && steerVersion === undefined) throw new Error('Check the current worker turn.')
              const text = data.slice(0, -1).replace(/^\x1b\[200~([\s\S]*)\x1b\[201~$/, '$1')
              return complete(quick.send({ ...target, text, conversation, steerVersion }, true, 'worker'))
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
        fail(error)
      }
    })
  })

  server.once('listening', () => {
    // Desktop and standalone shell capabilities are separate and never
    // exposed to the renderer, terminal environment or session list.
    const address = server.address()
    if (typeof address === 'string') {
      for (const [path, key] of [[address + '.desktop', desktopKey], [address + '.shell', shellKey]]) {
        writeJson(path, key)
        server.once('close', () => {
          try {
            if (JSON.parse(readFileSync(path, 'utf8')) === key) unlinkSync(path)
          } catch { /* runtime directory already removed */ }
        })
      }
    }
    quick.start()
  })

  function shutdown(requester?: Socket) {
    if (stopping) return
    // Pruning can emit layout.changed. Only the final snapshot below may
    // save during shutdown, before the sessions and subscriptions go away.
    stopping = true
    agents.prune()
    if (savedLayout !== undefined && savedLayout === layoutStamp() &&
        (!layout.incompleteRestore || recoveryCopy)) persistLayout()
    clearInterval(agentTimer)
    quick.dispose()
    reports.stop()
    void codex.stop()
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
