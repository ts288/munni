export interface GitTarget {
  taskId?: string
  sessionId?: string
}

export interface GitCommit {
  hash: string
  parents: string[]
  author: string
  time: number
  subject: string
  branches: string[]
}

export interface GitStatus {
  root: string
  head?: string
  branch?: string
  changed: number
  ahead?: number
}

export interface GitView {
  directory: string
  source: 'agent' | 'terminal' | 'task' | 'plan' | 'manual'
  status?: GitStatus
  commits?: GitCommit[]
  more?: boolean
  error?: string
}

export interface WorkspaceStatus {
  tabId: string
  checkedAt: number
  repositories: RepositoryStatus[]
  errors: string[]
}

export interface WorktreeApi {
  inclusion(tabId: string, repoId: string, sha: string): Promise<{ worktreeId: string; included: boolean }[]>
  workspace(tabId: string, remoteRepoId?: string): Promise<WorkspaceStatus>
  read(target: GitTarget, limit: number): Promise<GitView>
  connect(target: GitTarget, reset: boolean): Promise<boolean>
}

export interface GitFile {
  path: string
  from?: string
  index: string
  working: string
  conflict?: boolean
}

export interface WorkspaceTree {
  worktreeId: string
  directory: string
  source: GitView['source']
  role?: 'pr' | 'worker' | 'integration'
  head?: string
  branch?: string
  files: GitFile[]
  fileError?: string
  comparison?: Comparison
}

export interface RepositoryStatus {
  repoId: string
  repository: string
  trees: WorkspaceTree[]
  commits: PendingCommit[]
}

export type PendingKind = 'pending' | 'first' | 'integration'
export interface Comparison {
  kind: PendingKind | 'unknown' | 'copy'
  checkedAt: number
  source: 'local' | 'remote'
  remote?: string
  branch?: string
  base?: string
  reason?: string
  diverged?: boolean
  partial?: boolean
  lastSuccess?: number
}
export interface PendingCommit {
  sha: string
  title: string
  time: number
  merge: boolean
  targets: { worktreeId: string; kind: PendingKind }[]
}
