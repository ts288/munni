import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// Resolve only from the installed Munni CLI, never a terminal's working directory.
const root = join(__dirname, '../../../skills')
const tracking = 'munni-work-tracking'

function readSkill(name: string) {
  const directory = join(root, name)
  const file = join(directory, 'SKILL.md')
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return
  const text = readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
  const header = /^---\n([\s\S]*?)\n---\n/.exec(text)
  if (!header || /^name: (.+)$/m.exec(header[1])?.[1] !== name) return
  const description = /^description: (.+)$/m.exec(header[1])?.[1]
  const body = text.slice(header[0].length).trim()
  if (description && body) return { name, file, description, body }
}

export function restoredContext(taskId: string) {
  return `Munni restored Task ${taskId}. Before resuming assigned work, check munni context show ${taskId} --json for current decisions, plan revision, dependencies and tests. Verify the working directory before editing. Restoring a Task does not authorize work.`
}

export const contextStyle = "Write the Context question as one short line. In --answer='- …' use real line breaks and one '- ' bullet per fact. Use concise Korean 개조식 phrases such as '작업자별 환경변수 유지' or '권한 전달 범위 미확인'. In discussion arrays use one phrase per item without a bullet marker."

export function skillCatalog() {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return
  const entries = []
  let workflow
  for (const name of readdirSync(root).sort()) {
    if (name === 'munni-context-recovery' || !/^munni-[a-z0-9-]+$/.test(name)) continue
    const skill = readSkill(name)
    if (!skill) continue
    if (name === tracking) workflow = skill.body
    entries.push(`- ${name} (${JSON.stringify(skill.file)}): ${skill.description}`)
  }
  if (!entries.length) return
  return [
    'You are running in a verified Munni terminal. These local skills apply only in this Munni session. Read the relevant SKILL.md when needed. Ignore this catalog outside Munni.',
    ...entries,
    'For workspace session inspection or closure, read munni-session-close before taking action.',
    'When the user starts refining a Munni plan, read munni-discussion immediately. Keep their original requests linked to the discussion tree through decisions and revisits. Do not register a plan until requested.',
    'Use standalone munni commands for generated JSON: context branch --edit-json and plan update --plan-json. Avoid shell redirection, pipes and wrapper scripts.',
    'For each direct user exchange, including status questions, check the current Task via munni pane current --json. If linked, immediately before replying record it once with munni context turn TASK --question TEXT --answer TEXT. Skip automated messages, delegation, secrets and tool logs. Never import API history.',
    contextStyle,
    workflow ?? '',
  ].join('\n')
}
