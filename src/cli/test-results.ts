import { requireIntegrated, workerDirectory } from '../runtime/group-git'
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { stripVTControlCharacters } from 'node:util'
import { testLevel, testOwner, type TestReport, type TestRun } from '../shared/work'
import { boolean, parse, parseRevision, request, string, UsageError } from './common'
import { evidence, evidenceOptions } from './evidence'
import { activitySessionId } from './caller'

const usage = [
  'munni test list PLAN_TASK [--json]',
  'munni test run PLAN_TASK TEST --revision N [--group GROUP_ID] [--json] [--git] [--screenshot FILE] -- COMMAND [ARG ...]',
  'munni test record PLAN_TASK TEST --revision N --status passed|failed|skipped --summary TEXT [--log FILE] [--git] [--screenshot FILE] [--json]',
  'Run executes the exact arguments locally in the test owner’s Task directory. The server never executes submitted commands.',
].join('\n')

async function execute(args: string[], cwd: string, json: boolean) {
  const child = spawn(args[0], args.slice(1), { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
  let tail = Buffer.alloc(0)
  let truncated = false
  const capture = (chunk: Buffer) => {
    if (!json) process.stderr.write(chunk)
    if (tail.length + chunk.length > 65536) truncated = true
    tail = Buffer.concat([tail, chunk]).subarray(-65536)
  }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  const exitCode = await new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => resolve(code ?? 1))
  })
  return { exitCode, log: (truncated ? '[last 64 KiB]\n' : '') + stripVTControlCharacters(tail.toString('utf8')) }
}

export async function testCommand(command: string | undefined, args: string[]) {
  const separator = args.indexOf('--')
  const options = separator < 0 ? args : args.slice(0, separator)
  if (!command || command === '--help' || options.includes('--help')) return console.log(usage)
  if (!['run', 'record', 'list'].includes(command) || (command === 'run') !== (separator >= 0)) throw new UsageError(usage)
  const { values, positionals } = parse(options, {
    json: boolean, ...(command !== 'list' ? { revision: string, summary: string, git: boolean, screenshot: string } : {}),
    ...(command === 'run' ? { group: string } : {}),
    ...(command === 'record' ? { status: string, ...evidenceOptions } : {}),
  })
  if (positionals.length !== (command === 'list' ? 1 : 2)) throw new UsageError(usage)
  const [planTaskId, testId] = positionals
  const print = (value: unknown) => console.log(JSON.stringify(value, null, values.json ? undefined : 2))
  const work = await request('work.show', { taskId: planTaskId })
  if (command === 'list') {
    const checks = work.checks.filter(c => c.planTaskId === planTaskId || c.taskId === planTaskId)
    const owners = new Set(checks.map(c => c.planTaskId))
    const plans = new Map(await Promise.all([...owners].map(async taskId =>
      [taskId, await request('plan.show', { taskId })] as const)))
    return print(checks.flatMap(check => {
      const plan = plans.get(check.planTaskId)
      const scenario = plan?.tests.find(test => test.id === check.id)
      if (!plan || !scenario) return []
      if (testOwner(plan, scenario, plan.taskId) !== check.taskId ||
          testLevel(scenario) !== check.level || scenario.name !== check.name) {
        throw new Error('The test plan changed. Run munni test list again.')
      }
      return [{ ...check, revision: plan.revision, scenario }]
    }))
  }
  const revision = parseRevision(values.revision)
  const check = work.checks.find(c => c.id === testId && c.planTaskId === planTaskId)
  if (!check) throw new UsageError('No such test in this plan. Run munni test list ' + planTaskId)
  const node = work.nodes.find(n => n.id === check.taskId)
  if (!node) throw new Error('No Task for this test')
  const common = { planTaskId, testId, revision, since: work.cursor, sessionId: await activitySessionId(),
    summary: values.summary as string | undefined }
  const plan = await request('plan.show', { taskId: planTaskId })
  const scenario = plan?.tests.find(test => test.id === testId)
  if (!plan || !scenario || revision !== plan.revision ||
      testOwner(plan, scenario, planTaskId) !== node.id || testLevel(scenario) !== check.level) {
    throw new Error('Review the current plan revision before testing. Run munni test list ' + planTaskId + ' --json')
  }
  let report: TestReport
  if (command === 'run') {
    const targets = check.level === 'integration' ? (plan.groups ?? []).filter(g => g.worktree) : []
    const group = values.group === undefined && new Set(targets.map(g => g.worktree)).size === 1
      ? targets[0] : targets.find(g => g.id === values.group)
    if (targets.length && (!group || plan.status !== 'confirmed')) {
      throw new UsageError('통합 테스트를 실행할 최종 worktree의 --group을 지정하고 계획 확정을 확인하세요.')
    }
    for (const target of targets) await requireIntegrated(plan, target)
    if (values.group !== undefined && (check.level !== 'integration' || !group?.worktree || plan.status !== 'confirmed')) {
      throw new UsageError('--group requires an integration test and confirmed final worktree.')
    }
    // Git checks can outlive the plan or the Task assignment. Read both in one
    // server snapshot immediately before the remaining synchronous checks.
    const current = await request('work.show', { taskId: planTaskId })
    const ref = current.nodes.find(n => n.id === planTaskId)?.ownPlan
    const owner = current.nodes.find(n => n.id === node.id)
    if (ref?.id !== plan.id || ref.revision !== revision || !owner || owner.revision !== node.revision ||
        owner.effectiveWorkingDirectory !== node.effectiveWorkingDirectory ||
        !current.checks.some(c => c.id === testId && c.planTaskId === planTaskId && c.taskId === node.id && c.level === check.level)) {
      throw new Error('Check the current plan revision and test assignment before running tests.')
    }
    const phase = check.level === 'unit' && plan.phases.find(p => p.taskId === node.id ||
      (!p.taskId && (p.testIds?.includes(testId) || (scenario.commitId && p.commitIds?.includes(scenario.commitId)))))
    const assigned = phase && plan.groups?.find(g => g.repository && g.phaseIds.includes(phase.id))
    const cwd = phase && assigned
      ? workerDirectory(plan, assigned, phase.id, phase.taskId ? owner.workingDirectory : null)
      : realpathSync(group?.worktree ?? owner.effectiveWorkingDirectory)
    const argv = args.slice(separator + 1)
    if (!argv[0] || JSON.stringify(argv).length > 4096) throw new UsageError(usage)
    if (node.worker?.worktree && realpathSync(node.worker.worktree) !== cwd) {
      throw new Error('Planned worktree and Task directory differ. Reconcile them before running tests.')
    }
    const { exitCode, log } = await execute(argv, cwd, !!values.json)
    report = { ...common, cwd, source: 'command', command: argv, exitCode,
      status: exitCode === 0 ? 'passed' : 'failed', evidence: evidence(values, cwd, log) }
  } else {
    if (!values.summary || !['passed', 'failed', 'skipped'].includes(String(values.status))) throw new UsageError(usage)
    report = { ...common, cwd: process.cwd(), source: 'reported', status: values.status as TestRun['status'],
      evidence: evidence(values, process.cwd()) }
  }
  print(await request('test.record', report))
  if (report.exitCode) process.exitCode = report.exitCode
}
