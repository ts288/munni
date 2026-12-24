import type { PrPlan, TestPlan } from '../shared/plan'
import { PullRequestTitle } from './PullRequest'

type Props = { test: TestPlan } & (
  | { view: 'plan' }
  | { view: 'results'; prs: PrPlan[]; directory?: string }
)

export function TestCriteria(props: Props) {
  const { test } = props
  const planning = props.view === 'plan'
  return <dl>
    <div className="plan-field"><dt>{planning ? '사전 조건' : 'Preconditions'}</dt><dd>{test.given}</dd></div>
    <div className="plan-field"><dt>{planning ? '실행 순서' : 'Steps'}</dt><dd>
      <p>{test.when}</p>
      {!!test.steps.length && <ol>{test.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>}
    </dd></div>
    <div className="plan-field pass-criteria"><dt>{planning ? '통과 기준' : 'Pass criteria'}</dt><dd>{test.then}</dd></div>
    {!planning && <TestReferences {...props} />}
  </dl>
}

function TestReferences({ test, prs, directory }: Extract<Props, { view: 'results' }>) {
  const pr = prs.find(item => item.id === test.prId || item.commits.some(c => c.id === test.commitId))
  const commit = pr?.commits.find(c => c.id === test.commitId)
  return <>
    <div className="plan-field"><dt>Type</dt><dd>{test.type}</dd></div>
    {pr && <div className="plan-field"><dt>PR</dt><dd><PullRequestTitle pr={pr} directory={directory} /></dd></div>}
    {commit && <div className="plan-field"><dt>Commit</dt><dd>{commit.message}</dd></div>}
  </>
}
