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
}

export interface GitView {
  directory: string
  source: 'agent' | 'terminal' | 'task' | 'plan' | 'manual'
  status?: GitStatus
  commits?: GitCommit[]
  more?: boolean
  error?: string
}

export interface WorktreeApi {
  read(target: GitTarget, limit: number): Promise<GitView>
  connect(target: GitTarget, reset: boolean): Promise<boolean>
}
