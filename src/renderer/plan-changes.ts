import type { Plan, PlanComment } from '../shared/plan'
import { commentRange, sourceLocation, type TextRange } from '../shared/plan-comments'
import { sourceLines } from './implementation-outline'

export interface SentReview {
  revision: number
  comments: PlanComment[]
  sources?: Record<string, string>
  seen?: number[]
}

export interface ReviewMark {
  batch: SentReview
  index: number
  comment: PlanComment
  location?: string
  end?: number
  // Undefined means still waiting. An empty array marks a deletion, never
  // paint the adjacent unchanged line as the replacement.
  changed?: TextRange[]
}

// Reviews sent before we kept source snapshots have only a quote and offsets.
// Strip the known suffix backwards, since the plan itself often contains arrows.
function previousBody(plan: Plan, section: string, text: string, revision: number) {
  if (!section.startsWith('phase/')) return
  const prefix = 'Phase ' + section.slice(6) + ' · implementation: '
  for (let i = (plan.history?.length ?? 0) - 1; i >= 0; i--) {
    const entry = plan.history[i]
    if (entry.revision <= revision) break
    const field = entry.changes.find(s => s.startsWith(prefix))
    if (!field) continue
    const suffix = ' → ' + text
    if (!field.endsWith(suffix)) return
    text = field.slice(prefix.length, -suffix.length)
  }
  return text
}

// Match hard lines, independent of panel width, soft wrapping or blank lines.
// The common prefix/suffix also bound work for exceptionally large pastes.
function matches(a: string[], b: string[]) {
  const pairs: [number, number][] = [[-1, -1]]
  let start = 0, n = a.length, m = b.length
  while (start < n && start < m && a[start] === b[start]) {
    pairs.push([start, start])
    start++
  }
  while (n > start && m > start && a[n - 1] === b[m - 1]) { n--; m-- }
  const width = m - start + 1
  const size = width * (n - start + 1)
  if (size <= 1_000_000) {
    const lengths = new Uint32Array(size)
    for (let i = n - 1; i >= start; i--) {
      for (let j = m - 1; j >= start; j--) {
        const k = (i - start) * width + j - start
        lengths[k] = a[i] === b[j] ? 1 + lengths[k + width + 1] : Math.max(lengths[k + 1], lengths[k + width])
      }
    }
    for (let i = start, j = start; i < n && j < m;) {
      const k = (i - start) * width + j - start
      if (a[i] === b[j]) pairs.push([i++, j++])
      else if (lengths[k + width] >= lengths[k + 1]) i++
      else j++
    }
  }
  while (n <= a.length) pairs.push([n++, m++])
  return pairs
}

function compare(before: string, after: string) {
  const old = sourceLines(before), current = sourceLines(after)
  const a = old.map(l => before.slice(l.start, l.end).trim())
  const b = current.map(l => after.slice(l.start, l.end).trim())
  const pairs = matches(a, b)
  return (range: TextRange, quote: string) => {
    const first = old.findIndex(l => l.end > range.start)
    const last = old.findIndex(l => l.end >= range.end)
    const changed: TextRange[] = []
    let end: number | undefined, deleted = false
    for (let k = 1; k < pairs.length; k++) {
      const [left, top] = pairs[k - 1], [right, bottom] = pairs[k]
      if (left > last) break
      if (right === last) end = current[bottom]?.end
      // Only include additions within the selection or a continuation of
      // its last paragraph. A new heading starts a different responsibility.
      const insertion = left + 1 === right
      if (insertion) {
        if (left < first || top + 1 === bottom) continue
        if (left === last && (current[top + 1].gap || /^#{2,4}\s/.test(b[top + 1]))) continue
      } else if (right <= first || left >= last) continue
      if (top + 1 === bottom) {
        deleted = true
        end = (current[top] ?? current[bottom])?.end
        continue
      }
      // Adjacent one-for-one edits still belong to their own comments.
      const aligned = right - left === bottom - top
      const from = aligned ? top + Math.max(1, first - left) : top + 1
      const to = aligned ? top + Math.min(right - left - 1, last - left) : bottom - 1
      changed.push({ start: current[from].start, end: current[to].end })
    }
    // An intact quotation that just moved is not a response to the review.
    if ((deleted || changed.length) && !pairs.some(([i]) => i === first)) {
      const moved = after.indexOf(quote)
      if (moved >= 0 && moved === after.lastIndexOf(quote) && before.indexOf(quote) === before.lastIndexOf(quote)) {
        const line = current.findIndex(l => l.end > moved)
        if (a.slice(first, last + 1).every((value, i) => value === b[line + i])) return { end: moved + quote.length }
      }
    }
    if (changed.length) return { changed, end: changed.at(-1)!.end }
    return deleted ? { changed, end } : { end }
  }
}

export function testContent(text: string) {
  return text.split('\n').filter(s => !/^(담당 작업|PR|커밋) · /.test(s)).join('\n')
}

export function reviewMarks(plan: Plan, sent: SentReview[], section: string, text: string) {
  const marks: ReviewMark[] = []
  const test = section.startsWith('test/')
  for (const batch of sent) {
    if (batch.revision > plan.revision) continue
    let compareRange: ReturnType<typeof compare> | undefined
    let before: string | undefined
    batch.comments.forEach((comment, index) => {
      if (comment.section !== section) return
      const mark: ReviewMark = { batch, index, comment }
      marks.push(mark)
      if (test) {
        mark.end = text.length
        if (plan.revision > batch.revision && testContent(text) !== testContent(comment.quote)) {
          mark.changed = text ? [{ start: 0, end: text.length }] : []
        }
        return
      }
      if (plan.revision === batch.revision) {
        mark.end = commentRange(text, comment)?.end
        return
      }
      before ??= batch.sources?.[section] ?? previousBody(plan, section, text, batch.revision)
      const range = before && commentRange(before, comment)
      if (before && range) {
        mark.location = sourceLocation(before, range)
        compareRange ??= compare(before, text)
        Object.assign(mark, compareRange(range, comment.quote))
      } else {
        mark.end = commentRange(text, { ...comment, range: undefined })?.end
      }
    })
  }
  return marks
}

// A focused Plan deliberately hides other agents' sections. Only an explicit
// removal in the saved history is evidence that a whole section disappeared.
export function removedMarks(plan: Plan, sent: SentReview[]) {
  const marks: ReviewMark[] = []
  for (const batch of sent) batch.comments.forEach((comment, index) => {
    const { section } = comment
    const test = section.startsWith('test/')
    if (!test && !section.startsWith('phase/')) return
    const id = section.slice(test ? 5 : 6)
    if ((test ? plan.tests : plan.phases).some(item => item.id === id)) return
    const prefix = 'Removed ' + (test ? 'Test ' : 'Phase ') + id + ' · '
    if (plan.history?.some(h => h.revision > batch.revision && h.changes.some(s => s.startsWith(prefix)))) {
      marks.push({ batch, index, comment, changed: [] })
    }
  })
  return marks
}
