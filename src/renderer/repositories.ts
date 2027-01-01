import type { RepositoryStatus, WorkspaceStatus, PendingKind, PendingCommit } from '../shared/git'
import type { CommitLink } from '../shared/requests'
import type { commitIndex } from './issues'

export type Links = ReturnType<typeof commitIndex>
export type Category = 'files' | 'commits' | 'history'
export type RepoChoice = { repoId?: string; category?: Category; sha?: string; unlinked?: boolean; limit?: number }

export function totals(repo: RepositoryStatus) {
  const count = (kind: PendingKind) => repo.commits.filter(commit => commit.targets.some(t => t.kind === kind)).length
  return {
    files: repo.trees.reduce((n, t) => n + t.files.length, 0),
    pending: count('pending'),
    first: count('first'),
    integration: count('integration'),
    partial: repo.trees.some(t => t.comparison?.partial),
    unknown: repo.trees.length ? repo.trees.filter(t => t.fileError || t.comparison?.kind === 'unknown').length : 1,
  }
}

export function repositories(status: WorkspaceStatus | undefined, links: Links) {
  const map = new Map(status?.repositories.map(r => [r.repoId, r]))
  for (const { repoId, repository } of links.byCommit.values()) {
    if (!map.has(repoId)) map.set(repoId, { repoId, repository, trees: [], commits: [] })
  }
  const rank = (r: RepositoryStatus) =>
    r.commits.length || r.trees.some(t => t.files.length) ? 0 : totals(r).unknown ? 1 : 2
  return [...map.values()].sort(
    (a, b) => rank(a) - rank(b) || a.repository.localeCompare(b.repository) || a.repoId.localeCompare(b.repoId)
  )
}

export function categoryFor(repo: RepositoryStatus, selected?: Category): Category {
  return selected ?? (!repo.trees.length ? 'history' : repo.commits.length && !totals(repo).files ? 'commits' : 'files')
}

const pageSize = 60
export function rowLimit(rows: { sha: string }[], choice: RepoChoice) {
  const selected = choice.sha ? rows.findIndex(row => row.sha === choice.sha) : -1
  return Math.max(choice.limit ?? pageSize, Math.ceil((selected + 1) / pageSize) * pageSize)
}

export function commitRows(
  repo: RepositoryStatus,
  links: Links,
  category: Category,
  unlinked: boolean
): (PendingCommit | CommitLink)[] {
  if (category === 'history')
    return [...links.byCommit.values()]
      .reverse()
      .filter(link => link.repoId === repo.repoId)
      .sort((a, b) => b.time - a.time)
  return repo.commits.filter(commit => !unlinked || !links.byCommit.has(repo.repoId + ':' + commit.sha))
}
