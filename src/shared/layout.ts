import type { PaneTree } from './types'
import type { PlanContent } from './plan'

export function terminalName(name: string, kind = 'Session') {
  if (typeof name !== 'string' || !name.trim() || name.length > 120 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) {
    throw new Error(`${kind} name must contain 1–120 characters on one line`)
  }
  return name.trim()
}

export function taskLabel(title: string, fallback = 'Agent') {
  return title.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 120).trim() || fallback
}

const characters = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const numberedTitle = /^(?:(?:task|phase|작업)\s*|#)?(\d{1,3})\s*(?:[·)]\s*|[:.-]\s+)/i

// Only tab labels are compact. Keep the full title for the session and its tooltip.
export function compactTabName(title: string, order?: number, caption?: string) {
  const clean = (value: string) => value.replace(/[\s\p{Cc}]+/gu, ' ').trim()
  const full = clean(title)
  const number = order ?? Number(full.match(numberedTitle)?.[1])
  const prefix = number > 0 ? String(number).padStart(2, '0') + ' · ' : ''
  const body = clean(caption ?? '').replace(numberedTitle, '') || full.replace(numberedTitle, '') || 'Agent'
  const limit = 15 - prefix.length
  const parts: string[] = []
  for (const { segment } of characters.segment(body)) {
    if (parts.length === limit) {
      // Old plans can have only a long sentence. Prefer a whole word before the ellipsis.
      const cut = parts.lastIndexOf(' ')
      return prefix + parts.slice(0, cut >= limit / 2 ? cut : limit - 1).join('').trimEnd() + '…'
    }
    parts.push(segment)
  }
  return prefix + body
}

export function agentTabName(task: { id: string; title: string }, plan?: Pick<PlanContent, 'phases' | 'workers'> | null) {
  const phase = plan?.phases.findIndex(item => item.taskId === task.id) ?? -1
  if (phase >= 0) return compactTabName(task.title, phase + 1, plan?.phases[phase].tabTitle)
  const worker = plan?.workers.findIndex(item => item.taskId === task.id) ?? -1
  return compactTabName(task.title, worker >= 0 ? worker + 1 : undefined)
}

export function* terminalPanes(tree: PaneTree): Generator<Extract<PaneTree, { kind: 'terminal' }>> {
  if (tree.kind === 'terminal') yield tree
  else {
    yield* terminalPanes(tree.first)
    yield* terminalPanes(tree.second)
  }
}

export function containsPane(tree: PaneTree, paneId: string): boolean {
  return tree.kind === 'terminal' ? tree.id === paneId
    : containsPane(tree.first, paneId) || containsPane(tree.second, paneId)
}

export function replacePane(tree: PaneTree, paneId: string, replacement: PaneTree | null): PaneTree | null {
  if (tree.kind === 'terminal') return tree.id === paneId ? replacement : tree
  if (containsPane(tree.first, paneId)) {
    const first = replacePane(tree.first, paneId, replacement)
    return first ? { ...tree, first } : tree.second
  }
  const second = replacePane(tree.second, paneId, replacement)
  return second ? { ...tree, second } : tree.first
}
