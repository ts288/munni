import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { GitCommit, GitView } from '../shared/git'
import { gitGraph } from '../shared/git-graph'
import type { Plan } from '../shared/plan'
import type { TerminalSession } from '../shared/types'
import type { Work, WorkNode } from '../shared/work'
import { EvidenceView, Stamp } from './Activity'
import { Icon, IconButton } from './icons'
import { prTarget, PullRequestTitle } from './PullRequest'

function message(error: unknown) {
  return String(error).replace(/^Error: Error invoking remote method '[^']+': Error: /, '')
}

export function useWorktree(node: WorkNode | undefined, session: TerminalSession | undefined, enabled: boolean) {
  const taskId = node?.id
  const sessionId = session?.id
  const [length, setLength] = useState(80)
  const [version, setVersion] = useState(0)
  const [connecting, setConnecting] = useState(false)
  const [connectionError, setConnectionError] = useState('')
  const [data, setData] = useState<{ key: string; view?: GitView; error?: string }>()
  const [loading, setLoading] = useState(false)
  const key = JSON.stringify([taskId, sessionId, session?.agentCwd, node?.effectiveWorkingDirectory, node?.worker?.worktree])
  const limit = length
  const refresh = () => setVersion(v => v + 1)
  useEffect(() => {
    if (!enabled || (!taskId && !sessionId)) return
    let active = true
    setLoading(true)
    window.munni.git.read({ taskId, sessionId }, limit).then(view => {
      if (active) setData({ key, view })
    }).catch(error => {
      if (active) setData({ key, error: message(error) })
    }).finally(() => {
      if (active) setLoading(false)
    })
    window.addEventListener('focus', refresh)
    return () => {
      active = false
      window.removeEventListener('focus', refresh)
    }
  }, [enabled, key, taskId, sessionId, limit, version, session?.agent, session?.agentVersion, node?.revision])

  async function connect(reset: boolean) {
    setConnectionError('')
    setConnecting(true)
    try {
      if (await window.munni.git.connect({ taskId, sessionId }, reset)) {
        setData(undefined)
        setLength(80)
        refresh()
      }
    } catch (error) { setConnectionError(message(error)) }
    finally { setConnecting(false) }
  }

  const current = data?.key === key ? data : undefined
  return {
    view: current?.view, error: current?.error || current?.view?.error, loading,
    connectionError, connecting, connect, refresh,
    loadMore: length < 2000 ? () => setLength(n => Math.min(2000, n + 80)) : undefined,
  }
}

type GitState = ReturnType<typeof useWorktree>
const paths = { agent: 'Agent', task: 'Task', plan: 'Plan', terminal: 'Terminal', manual: 'Linked' }

export function WorktreeSummary({ view, task, initialCwd }: { view?: GitView; task?: string; initialCwd?: string }) {
  const status = view?.status
  const branch = status?.branch ?? (status?.head ? 'HEAD · ' + status.head.slice(0, 8) : undefined)
  return <details className="worktree-summary">
    <summary title={status?.root || view?.directory || task}>
      <Icon name="branch" size={13} />
      <span title={branch}>{branch ?? 'Working directories'}</span>
      {status && <small className={status.changed ? 'dirty' : ''}>
        {status.changed} {status.changed === 1 ? 'file' : 'files'} changed
      </small>}
    </summary>
    {view && <p>Worktree · {paths[view.source]}<code>{status?.root ?? view.directory}</code></p>}
    {task && <p>Task<code>{task}</code></p>}
    {initialCwd && <p>Started in<code>{initialCwd}</code></p>}
  </details>
}

function PlannedChanges({ node, plan, work, plannedOnly }: { node: WorkNode; plan?: Plan; work: Work; plannedOnly?: boolean }) {
  const evidence = plannedOnly ? undefined : work.events.filter(e => e.git && e.taskId === node.id).at(-1)
  const delegated = new Map<string, string>()
  if (plan?.taskId === node.id) {
    for (const worker of plan.workers) {
      const name = work.nodes.find(n => n.id === worker.taskId)?.title ?? worker.role
      for (const id of worker.commitIds) delegated.set(id, name)
    }
  }
  const prs = plan?.prs.flatMap(pr => {
    const commits = pr.commits.filter(c => !delegated.has(c.id))
    return commits.length || !pr.commits.length ? [{ ...pr, commits }] : []
  })
  return <>
    {!!node.worker?.branch && <div className="branch-line"><Icon name="branch" />{node.worker.branch}</div>}
    {node.worker?.worktree && <code className="reason">{node.worker.worktree}</code>}
    {!prs?.length && <p className="reason">No planned pull requests for this agent.</p>}
    {prs?.map(pr => <div className="git-pr" key={pr.id}>
      <h3><PullRequestTitle pr={pr} directory={node.effectiveWorkingDirectory} /></h3>
      <p className="reason">{prTarget(pr).scope}</p>
      {pr.commits.map(c => <details key={c.id}>
        <summary><span className={'status-dot ' + c.status} /> {c.order}. {c.message}</summary>
        <p>{c.purpose}</p><p className="reason">{c.status.replace('_', ' ')}</p>
        {c.plannedFiles.map((f, i) => <code key={i}>{f}</code>)}
      </details>)}
    </div>)}
    {!!delegated.size && <details>
      <summary>Delegated commits · {delegated.size}</summary>
      {plan?.prs.map(pr => {
        const delegatedCommits = pr.commits.filter(c => delegated.has(c.id))
        if (!delegatedCommits.length) return null
        return <div key={pr.id}>
          <h3><PullRequestTitle pr={pr} directory={node.effectiveWorkingDirectory} /></h3>
          {delegatedCommits.map(c => <p key={c.id}><span className="reason">{delegated.get(c.id)}</span> · {c.message}</p>)}
        </div>
      })}
    </details>}
    {evidence?.git && <details>
      <summary>Last Git snapshot · <Stamp at={evidence.at} /></summary>
      <p>{evidence.git.branch || 'Detached HEAD'} · {evidence.git.head.slice(0, 8)}</p>
      <EvidenceView key={evidence.seq} event={evidence} />
    </details>}
  </>
}

const palette = ['var(--accent)', 'var(--green)', 'var(--purple)', 'light-dark(#803d1c, #fab387)',
  'light-dark(#2b747c, #94e2d5)', 'var(--danger)', 'var(--yellow)']
const stroke = (color: number) => palette[color % palette.length]
const x = (index: number) => index * 12 + 9

export function CommitGraph({ commits, head }: { commits: GitCommit[]; head: string }) {
  const { rows, columns } = useMemo(() => gitGraph(commits), [commits])
  const [selected, setSelected] = useState<string>()
  const active = commits.find(c => c.hash === selected)
  const width = x(columns) - 2
  return <>
    <div className="commit-rows" style={{ minWidth: width + 94 }}>
      {rows.map(({ commit, lanes, column, edges, point }) => {
        const isHead = commit.hash === head
        const refs = [...(isHead ? ['HEAD'] : []), ...commit.branches]
        const title = [refs.join(' · '), commit.subject, commit.author, new Date(commit.time).toLocaleString(), commit.hash]
          .filter(Boolean).join('\n')
        return <button key={commit.hash} type="button" className="commit-row" title={title}
          aria-pressed={selected === commit.hash} onClick={() => setSelected(selected === commit.hash ? undefined : commit.hash)}>
          <svg aria-hidden="true" width={width} height="46" fill="none" strokeWidth="1.8">
            {lanes.map((lane, i) => <path key={lane.hash} stroke={stroke(lane.color)} d={'M' + x(i) + ' 0v23'} />)}
            {edges.map(({ from, to, color }, i) => <path key={i} stroke={stroke(color)}
              d={'M' + x(from) + ' 23C' + x(from) + ' 37 ' + x(to) + ' 32 ' + x(to) + ' 46'} />)}
            {isHead && <circle cx={x(column)} cy="23" r="6.5" stroke={stroke(point.color)} strokeWidth="1" />}
            <circle cx={x(column)} cy="23" r="3.7" fill={stroke(point.color)} />
          </svg>
          <span className="commit-label">
            <span>{commit.subject || '(no subject)'}</span>
            <span className="commit-meta">
              <span>{commit.hash.slice(0, 7)}</span>
              {refs.length ? <span className={'commit-refs' + (isHead ? ' head' : '')}>{refs.join(' · ')}</span>
                : <span>{commit.author}</span>}
            </span>
          </span>
        </button>
      })}
    </div>
    {active && <div className="commit-info">
      <IconButton label="Close commit details" icon="close" onClick={() => setSelected(undefined)} />
      <strong>{active.subject}</strong>
      <p>{active.author} · <Stamp at={active.time} /></p>
      <code>{active.hash}</code>
      {!!active.branches.length && <p>{active.branches.join(' · ')}</p>}
    </div>}
  </>
}

export function GitPanel({ git, node, work, plan, error, loading, children, plannedOnly }: {
  plannedOnly?: boolean
  git: GitState; node?: WorkNode; work?: Work; plan?: Plan; error?: string; loading: boolean; children?: ReactNode
}) {
  return <div className="plan-content git-panel">
    <section className={plannedOnly ? 'git-plan pending' : 'git-plan'} aria-label="Planned changes">
      {children}
      <div className="plan-kicker">Pull requests &amp; commits</div>
      {error ? <p role="alert">{error}</p> : loading ? <p className="reason">Loading plan…</p> :
        node && work ? <PlannedChanges node={node} plan={plan} work={work} plannedOnly={plannedOnly} /> :
        <p className="reason">No task linked.</p>}
    </section>
    {!plannedOnly && <LocalHistory git={git} />}
  </div>
}

function LocalHistory({ git }: { git: GitState }) {
  const { view, connecting } = git
  const manual = view?.source === 'manual'
  const status = view?.status
  return <>
    <div className="git-toolbar">
      <span>Local history</span>
      <button className="text-action" type="button" disabled={connecting} onClick={() => void git.connect(false)}
        title="Choose a local worktree for this agent"><Icon name="folder" />{manual ? 'Change' : 'Connect'}</button>
      <IconButton icon="refresh" label="Refresh Git history" disabled={git.loading || connecting} onClick={git.refresh} />
    </div>
    {manual && <div className="git-link">
      <span title={view.directory}>{view.directory}</span>
      <button className="text-action" disabled={connecting} onClick={() => void git.connect(true)}>Use auto</button>
    </div>}
    {git.connectionError && <p className="git-error" role="alert">{git.connectionError}</p>}
    <section className="git-history" aria-label="Local commit history" aria-busy={git.loading}>
      {git.error ? <div className="git-placeholder">
        <p>{git.error}</p><code>{view?.directory}</code>
      </div> : status && !status.head ? <p className="git-placeholder">No commits yet.</p> :
        status?.head && view?.commits ? <>
          <CommitGraph commits={view.commits} head={status.head} />
          {view.more && (git.loadMore ? <button className="text-action git-more" disabled={git.loading}
            onClick={git.loadMore}>Show older commits</button> : <p className="git-placeholder">Showing the latest 2,000 commits.</p>)}
        </> : <p className="git-placeholder">Reading local history…</p>}
    </section>
  </>
}
