import { QueryOrder } from './board-navigation'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { GitFile, WorkspaceStatus, RepositoryStatus, WorkspaceTree, PendingKind } from '../shared/git'
import type { CommitLink } from '../shared/requests'
import { categoryFor, commitRows, rowLimit, repositories, totals, type Links, type RepoChoice } from './repositories'
import { Icon, IconButton } from './icons'

const date = new Intl.DateTimeFormat('ko-KR', {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})
const labels = {
  pending: '미푸시',
  first: '첫 push 후보',
  integration: '통합 대기',
  copy: '통합용 복사본',
  unknown: '미확인',
}
const modes = { files: '미커밋 파일', commits: '미푸시 커밋', history: '등록 이력' }
const changes: Record<string, string> = {
  M: '수정',
  R: '이름 변경',
  C: '복사',
  D: '삭제',
  A: '추가',
  T: '유형 변경',
  '?': '미추적',
}

export function useWorkspaceGit(tabId: string | undefined, links: Links, active: boolean) {
  const [results, setResults] = useState<Record<string, WorkspaceStatus>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const order = useRef(new QueryOrder())
  const refresh = useCallback(
    (remoteRepoId?: string) => {
      if (!tabId) return
      const current = order.current.begin(tabId)
      setBusy(true)
      setError('')
      void window.munni.git
        .workspace(tabId, remoteRepoId)
        .then(next => {
          if (current(next.tabId)) setResults(prev => ({ ...prev, [next.tabId]: next }))
        })
        .catch(() => {
          if (current(tabId)) setError('저장소 조회 실패 · 다시 시도해 주세요.')
        })
        .finally(() => {
          if (current(tabId)) setBusy(false)
        })
    },
    [tabId]
  )
  const fingerprint = [...links.byCommit.keys()].join(',')
  useEffect(() => {
    refresh()
    const focus = () => {
      if (active) refresh()
    }
    window.addEventListener('focus', focus)
    return () => {
      order.current.invalidate()
      window.removeEventListener('focus', focus)
    }
  }, [refresh, active, fingerprint])
  const status = tabId ? results[tabId] : undefined
  return { status, busy, refresh, error, repos: repositories(status, links) }
}

type Git = ReturnType<typeof useWorkspaceGit>
type Props = {
  git: Git
  choice: RepoChoice
  links: Links
  choose: (next: RepoChoice) => void
  origin: (link: CommitLink) => void
  inspect: (sha: string) => void
}

function Origin({ link, links, open }: { link?: CommitLink; links: Links; open: Props['origin'] }) {
  if (!link) return <span className="git-unlinked">미연결</span>
  const item = link.requestId && links.owners.get(link.requestId)
  return (
    <button className="git-origin" data-origin={link.sha} onClick={() => open(link)}>
      {link.taskId ? '계획 Task 연결' : item ? item.title : '원래 지시 확인 불가'} ↗
    </button>
  )
}

function FileRow({ file }: { file: GitFile }) {
  return (
    <li className="git-file">
      <span>
        {file.conflict ? (
          '충돌'
        ) : (
          <>
            {file.index !== '.' && <b>스테이징 · {changes[file.index] ?? file.index}</b>}
            {file.working !== '.' && (
              <span>{file.working === '?' ? '미추적' : '작업 중 · ' + (changes[file.working] ?? file.working)}</span>
            )}
          </>
        )}
      </span>
      <span>
        {file.from && file.from + ' → '}
        {file.path}
      </span>
    </li>
  )
}

function Target({ tree }: { tree: WorkspaceTree }) {
  const c = tree.comparison
  if (!c) return null
  return (
    <div className="git-target">
      <strong>
        {tree.branch ?? 'HEAD'}
        {c.branch && ' → ' + (c.remote ? c.remote + '/' : '') + c.branch}
      </strong>
      <span>
        {c.kind === 'first' && '원격 브랜치 없음 · '}
        {c.kind === 'pending' ? '대상 비교' : labels[c.kind]}
        {c.diverged && ' · 분기됨'}
        {c.partial && ' · 일부만 표시'}
        {c.reason && ' · ' + c.reason}
      </span>
      <small>
        {c.source === 'remote' ? '원격 확인' : '로컬 기준'} · {date.format(c.checkedAt)}
        {c.kind === 'unknown' && c.lastSuccess && ' · 마지막 성공 ' + date.format(c.lastSuccess)}
      </small>
      {tree.fileError && <span>{tree.fileError}</span>}
    </div>
  )
}

function RepositoryCounts({ repo }: { repo: RepositoryStatus }) {
  const n = totals(repo)
  const unavailable = !repo.trees.some(t => t.comparison?.kind === 'pending' || t.comparison?.kind === 'first')
  return (
    <span className="repo-counts">
      <span>미커밋 {repo.trees.every(t => t.fileError) ? '—' : n.files}</span>
      <span>
        미푸시 {unavailable ? '—' : n.pending}
        {!unavailable && n.partial && '+'}
      </span>
      {!!n.first && (
        <span>
          첫 push 후보 {n.first}
          {n.partial && '+'}
        </span>
      )}
      {!!n.integration && (
        <span>
          통합 대기 {n.integration}
          {n.partial && '+'}
        </span>
      )}
      {!!n.unknown && <b>미확인 {n.unknown}</b>}
    </span>
  )
}

function Branches({ repo, sha }: { repo: RepositoryStatus; sha: string }) {
  const commit = repo.commits.find(c => c.sha === sha)
  if (!commit) return null
  const targets = commit.targets.map(t => {
    const tree = repo.trees.find(tree => tree.worktreeId === t.worktreeId)
    const c = tree?.comparison
    return (
      <span key={t.worktreeId}>
        {labels[t.kind]} · {c?.remote && c.remote + '/'}
        {c?.branch ?? tree?.branch}
        {c?.diverged && ' · 분기됨'}
      </span>
    )
  })
  return targets.length === 1 ? (
    targets[0]
  ) : (
    <details>
      <summary>
        {targets[0]} 외 {targets.length - 1}개
      </summary>
      {targets.slice(1)}
    </details>
  )
}

export function selectedRepo(repos: RepositoryStatus[], choice: RepoChoice) {
  return choice.repoId ? repos.find(r => r.repoId === choice.repoId) : repos[0]
}

export function RepositoryChanges({ git, choice, links, choose, origin, inspect }: Props) {
  const { busy, status, repos, refresh, error } = git
  const repo = selectedRepo(repos, choice)
  const category = repo && categoryFor(repo, choice.category)
  const n = repo && totals(repo)
  const rows = repo && category ? commitRows(repo, links, category, !!choice.unlinked) : []
  const limit = rowLimit(rows, choice)
  return (
    <section className="requests repositories" aria-label="저장소 변경">
      <div className="request-heading">
        <span role="status">
          {busy ? '조회 중… ' : ''}
          {status && '로컬 조회 ' + date.format(status.checkedAt)}
        </span>
        <div className="request-actions">
          <button className="text-action" disabled={busy} onClick={() => refresh()}>
            새로고침
          </button>
          <button className="text-action" disabled={busy || !repo?.trees.length} onClick={() => refresh(repo?.repoId)}>
            원격 새로고침
          </button>
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
      {status?.errors.map((message, i) => (
        <p role="alert" key={i}>
          미확인 · {message}
        </p>
      ))}
      {status && !repos.length && !status.errors.length && <p className="request-empty">연결된 저장소 없음</p>}
      <nav className="repo-list" aria-label="연결된 저장소">
        {repos.map(r => (
          <button
            data-repo={r.repoId}
            key={r.repoId}
            aria-pressed={repo === r}
            onClick={() => choose({ repoId: r.repoId })}
          >
            <Icon name="folder" />
            <strong>
              {r.repository}
              {repos.some(o => o !== r && o.repository === r.repository) && ' · ' + r.repoId.slice(0, 6)}
            </strong>
            <RepositoryCounts repo={r} />
          </button>
        ))}
      </nav>
      {!repo && choice.repoId && !busy && <p>저장소 연결이 사라졌어요. 남은 등록 이력을 확인하세요.</p>}
      {repo && n && category && (
        <>
          <nav className="request-filters repo-tabs" aria-label="저장소 상세">
            {(['files', 'commits', 'history'] as const).map(key => (
              <button
                key={key}
                aria-pressed={category === key}
                onClick={() => choose({ repoId: repo.repoId, category: key })}
              >
                {modes[key]}
              </button>
            ))}
            {category === 'commits' && (
              <label>
                <input
                  type="checkbox"
                  checked={!!choice.unlinked}
                  onChange={e =>
                    choose({
                      ...choice,
                      repoId: repo.repoId,
                      category,
                      unlinked: e.target.checked,
                      limit: undefined,
                      sha: undefined,
                    })
                  }
                />{' '}
                미연결만
              </label>
            )}
          </nav>
          {!repo.trees.length && <p>worktree 연결이 없어 현재 상태는 미확인이에요.</p>}
          {category === 'files' ? (
            <>
              {!n.files && !repo.trees.some(t => t.fileError) && !!repo.trees.length && (
                <p className="git-empty">미커밋 파일 없음</p>
              )}
              {repo.trees.map(t => (
                <section key={t.worktreeId} className="git-tree">
                  <h3>
                    {t.branch ?? 'HEAD'} · {t.fileError ? '미확인' : t.files.length + '개'}
                  </h3>
                  <p>{t.directory}</p>
                  {t.fileError && <p>{t.fileError}</p>}
                  <ul>
                    {t.files.map(file => (
                      <FileRow key={file.path} file={file} />
                    ))}
                  </ul>
                </section>
              ))}
            </>
          ) : (
            <>
              {(['history', 'pending', 'first', 'integration'] as const).map(kind => {
                const group = rows
                  .slice(0, limit)
                  .filter(row => kind === ('targets' in row ? primary(row.targets) : 'history'))
                if (!group.length) return null
                return (
                  <section className="git-group" key={kind}>
                    <h3>{kind === 'history' ? '등록 이력' : labels[kind]}</h3>
                    {group.map(row => (
                      <div className="repo-commit-row" key={row.sha} data-selected={row.sha === choice.sha}>
                        <button className="commit-title" data-sha={row.sha} onClick={() => inspect(row.sha)}>
                          <strong>{row.title}</strong>
                          <code>{row.sha.slice(0, 7)}</code>
                        </button>
                        <div className="git-meta">
                          <time>{date.format(row.time)}</time>
                          {'merge' in row && row.merge && <span>병합</span>}
                          <Branches repo={repo} sha={row.sha} />
                          <Origin link={links.byCommit.get(repo.repoId + ':' + row.sha)} links={links} open={origin} />
                        </div>
                      </div>
                    ))}
                  </section>
                )
              })}
              {rows.length > limit && (
                <button className="text-action" onClick={() => choose({ ...choice, limit: limit + 60 })}>
                  더 보기 · {rows.length - limit}개 남음
                </button>
              )}
              {!rows.length && (
                <p className="git-empty">
                  {category === 'history'
                    ? '등록된 커밋 없음'
                    : choice.unlinked
                      ? '미연결 커밋 없음'
                      : n.unknown
                        ? '확인된 미푸시 커밋 없음 · 미확인 대상이 있어요.'
                        : '변경 없음'}
                </p>
              )}
            </>
          )}
          {n.partial && <p>긴 이력의 일부만 표시했어요. 건수는 확인된 범위 기준입니다.</p>}
          {!!n.unknown && (
            <section className="git-group">
              <h3>미확인</h3>
              {repo.trees
                .filter(t => t.fileError || t.comparison?.kind === 'unknown')
                .map(t => (
                  <Target key={t.worktreeId} tree={t} />
                ))}
            </section>
          )}
        </>
      )}
    </section>
  )
}

function primary(targets: { kind: PendingKind }[]) {
  return targets.some(t => t.kind === 'pending')
    ? 'pending'
    : targets.some(t => t.kind === 'first')
      ? 'first'
      : 'integration'
}

function Inclusion({ tabId, repo, link }: { tabId: string; repo: RepositoryStatus; link: CommitLink }) {
  const [result, setResult] = useState<{ worktreeId: string; included: boolean }[]>()
  useEffect(() => {
    let active = true
    setResult(undefined)
    void window.munni.git
      .inclusion(tabId, repo.repoId, link.sha)
      .then(rows => {
        if (active) setResult(rows)
      })
      .catch(() => {
        if (active) setResult([])
      })
    return () => {
      active = false
    }
  }, [tabId, repo, link.sha])
  if (!result) return <p>대상 확인 중…</p>
  if (!result.length) return <p>대상 포함 여부 미확인</p>
  return (
    <>
      {result.map(({ worktreeId, included }) => {
        const c = repo.trees.find(t => t.worktreeId === worktreeId)?.comparison
        return (
          <span key={worktreeId}>
            {c?.source === 'remote' ? '원격 확인' : '로컬 기준'} · {c?.remote}/{c?.branch} ·{' '}
            {included ? '대상에 포함됨' : '대상에 없음'}
          </span>
        )
      })}
    </>
  )
}

export function RepositoryDetails({
  tabId,
  canBack,
  repo,
  choice,
  links,
  origin,
  back,
  collapse,
  centered,
  attention,
}: {
  tabId: string
  canBack: boolean
  repo?: RepositoryStatus
  choice: RepoChoice
  links: Links
  origin: Props['origin']
  back: () => void
  collapse: () => void
  centered: boolean
  attention?: ReactNode
}) {
  const sha = choice.sha
  const link = repo && sha ? links.byCommit.get(repo.repoId + ':' + sha) : undefined
  const commit = repo?.commits.find(c => c.sha === sha) ?? link
  return (
    <aside
      className="sidebar detail-sidebar"
      onKeyDown={e => {
        if (e.key === 'Escape') back()
      }}
    >
      {!centered && (
        <div className="section-bar">
          <span className="region-heading">저장소 상세</span>
          <IconButton icon="right" label="Hide right sidebar" onClick={collapse} />
        </div>
      )}
      {centered && (
        <button className="text-action request-back" onClick={back}>
          ← {canBack ? '뒤로' : '목록으로'}
        </button>
      )}
      {attention}
      <div className="request-inspector repo-inspector" tabIndex={-1}>
        {!repo ? (
          <p>저장소를 선택하세요.</p>
        ) : (
          <>
            <h2>{repo.repository}</h2>
            {sha && !commit && <p>현재 목록에서 이 커밋을 찾을 수 없어요.</p>}
            {commit && (
              <section className="commit-focus">
                <strong>{commit.title}</strong>
                <code>{commit.sha}</code>
                <time>{date.format(commit.time)}</time>
                <Branches repo={repo} sha={commit.sha} />
                {link && <Inclusion key={link.repoId + link.sha} tabId={tabId} repo={repo} link={link} />}
                <Origin link={link} links={links} open={origin} />
                {link?.taskId && <span>이슈 귀속 미확인</span>}
              </section>
            )}
            <h3>worktree · {repo.trees.length}</h3>
            {!repo.trees.length && <p>등록 이력만 남아 있어요. 현재 상태 미확인</p>}
            {repo.trees.map(t => (
              <section className="git-tree" key={t.worktreeId}>
                <Target tree={t} />
                <p>{t.directory}</p>
              </section>
            ))}
          </>
        )}
      </div>
    </aside>
  )
}
