import type { PrPlan } from '../shared/plan'

// Older multi-repository plans put the repository at the start of scope.
// Do not treat a free-form description as a repository or infer it from a PR ID.
export function prTarget(pr: PrPlan, directory?: string) {
  const scope = pr.scope?.trim() ?? ''
  const match = scope.match(/^([\w.-]+(?:\/[\w.-]+)?)\s+·\s+(.+)$/su)
  const repo = pr.repository || match?.[1]
  const fallback = directory?.replace(/\/+$/, '').split('/').at(-1)
  return {
    name: repo || fallback || '저장소 미지정',
    scope: match && match[1] === repo ? match[2] : scope,
  }
}

export function PullRequestTitle({ pr, directory }: { pr: PrPlan; directory?: string }) {
  return <span className="pr-title">
    <span className="pr-repository">{prTarget(pr, directory).name}</span>
    <strong>{pr.title}</strong>
  </span>
}
