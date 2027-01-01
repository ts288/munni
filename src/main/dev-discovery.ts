import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { DevTargets } from '../runtime/dev-targets'
import { writeJson } from '../runtime/json-file'
import { parseDevPlan, type DevPlan } from '../shared/dev'
import type { Plan } from '../shared/plan'

export type Runner = (args: string[], cwd: string) => Promise<string>
type Repo = { repository: string; worktree: string }

async function composeProject(directory: string, run: Runner, repos: Repo[]) {
  const candidates: DevPlan[] = []
  const projects = JSON.parse(await run(['compose', 'ls', '--all', '--format', 'json'], repos[0].repository))
  for (const { Name: project, ConfigFiles } of projects) {
    if (typeof ConfigFiles !== 'string') continue
    const [composeFile, ...overrides] = ConfigFiles.split(',')
    // Compose lists the overrides from our previous deployment. Regenerate only those we own.
    if (overrides.some(file => dirname(file) !== join(directory, 'dev') ||
        !/^[a-f0-9]{64}\.(override|images)\.json$/.test(basename(file)))) continue
    // An incomplete multi-file configuration could point at a different environment.
    if (!isAbsolute(composeFile) || !/^[a-z0-9][a-z0-9_-]*$/.test(project)) continue
    try {
      const config = JSON.parse(await run(['compose', '--project-name', project, '--file', composeFile,
        'config', '--format', 'json'], dirname(composeFile)))
      if (config.name !== project) continue
      const services: DevPlan['services'] = []
      for (const [name, service] of Object.entries(config.services)) {
        const { build } = service as { build?: { context: string; dockerfile?: string; dockerfile_inline?: string } }
        if (!build || build.dockerfile_inline || (build.dockerfile ?? 'Dockerfile') !== 'Dockerfile') continue
        const root = await realpath(build.context).catch(() => undefined)
        const repo = repos.find(r => r.repository === root || resolve(r.worktree) === root)
        if (repo) services.push({ name, worktree: repo.worktree })
      }
      if (repos.every(repo => services.filter(s => s.worktree === repo.worktree).length === 1)) {
        candidates.push(parseDevPlan({ project, composeFile, services }))
      }
    } catch { /* Ignore unavailable projects. Never forward raw Compose output. */ }
  }
  if (candidates.length === 1) return candidates[0]
}

export async function discoverTargets(directory: string, plan: Plan, run: Runner): Promise<DevTargets> {
  const target: DevTargets = {
    taskId: plan.taskId, planId: plan.id, content: plan.history?.at(-1)?.revision ?? 0,
    build: { state: 'waiting', manual: [] },
  }
  if (plan.dev) {
    target.dev = parseDevPlan(plan.dev)
    const selected = target.dev.services.map(s => s.worktree)
    target.build.manual = [...new Set((plan.groups ?? []).filter(g => !g.worktree || !selected.includes(g.worktree))
      .map(g => g.repository ? basename(g.repository) : g.title))]
    return target
  }
  const repos = new Map<string, Repo>()
  const manual = new Set<string>()
  for (const group of plan.groups ?? []) {
    const { repository, worktree } = group
    if (!repository || !worktree || !isAbsolute(repository) || !isAbsolute(worktree)) {
      manual.add(group.title)
      continue
    }
    const root = await realpath(repository).catch(() => undefined)
    if (!root || !(await lstat(join(root, 'Dockerfile')).catch(() => undefined))?.isFile()) {
      manual.add(basename(repository))
      continue
    }
    repos.set(worktree, { repository: root, worktree })
  }
  target.build.manual = [...manual]
  if (!repos.size) {
    target.build.state = 'manual'
    return target
  }
  const docker = [...repos.values()]
  target.dev = await composeProject(directory, run, docker).catch(() => undefined)
  if (target.dev) {
    target.build.redirect = true
    return target
  }

  // A Dockerfile supplies build instructions, but says nothing about which service to replace.
  const project = 'munni-' + createHash('sha256').update(JSON.stringify([plan.id, target.content])).digest('hex').slice(0, 16)
  const composeFile = join(directory, 'dev', project + '.compose.json')
  const services = docker.map(({ repository, worktree }, i) => ({
    name: (basename(repository).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'service') + '-' + (i + 1),
    worktree,
  }))
  writeJson(composeFile, { services: Object.fromEntries(services.map(s => [s.name, { build: { context: s.worktree } }])) })
  target.dev = parseDevPlan({ project, composeFile, services })
  target.build.buildOnly = true
  return target
}
