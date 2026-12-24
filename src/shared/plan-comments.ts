import type { PlanComment, TestPlan } from './plan'
import { testLevel } from './work'

// Stable IDs distinguish same-named unit and integration tests. Preserve
// exactly what the reviewer saw, even when a newer revision is published.
export function testQuote(test: TestPlan) {
  return [
    '[' + testLevel(test) + '] ' + test.name + ' (' + test.id + ')',
    '유형 · ' + test.type,
    ...(test.taskId ? ['담당 작업 · ' + test.taskId] : []),
    ...(test.prId ? ['PR · ' + test.prId] : []),
    ...(test.commitId ? ['커밋 · ' + test.commitId] : []),
    '목적 · ' + test.purpose,
    '조건 · ' + test.given,
    '실행 · ' + test.when,
    ...test.steps.map((step, index) => (index + 1) + '. ' + step),
    '완료 기준 · ' + test.then,
  ].join('\n')
}

export type TextRange = NonNullable<PlanComment['range']>

// All positions refer to the unchanged source text. A soft wrap in the
// sidebar must never become a newline in the quote sent to the agent.
export function trimRange(body: string, { start, end }: TextRange): TextRange | undefined {
  const selection = body.slice(start, end)
  const quote = selection.trim()
  if (!quote) return
  const offset = start + selection.indexOf(quote)
  return { start: offset, end: offset + quote.length }
}

export function commentRange(body: string, comment: PlanComment): TextRange | undefined {
  const { range, quote } = comment
  if (!quote) return
  if (range) {
    const { start, end } = range
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 &&
        end > start && end <= body.length && body.slice(start, end) === quote) return { start, end }
    return
  }
  // Pre-anchor comments can be placed only if their exact quote is unique.
  const start = body.indexOf(quote)
  if (start >= 0 && start === body.lastIndexOf(quote)) return { start, end: start + quote.length }
}

export function sourceLocation(body: string, { start, end }: TextRange) {
  const first = body.slice(0, start).split(/\r\n?|\n/)
  const last = body.slice(0, end).split(/\r\n?|\n/)
  return first.length === last.length
    ? first.length + '행 ' + (first.at(-1)!.length + 1) + '–' + last.at(-1)!.length + '열'
    : first.length + '–' + last.length + '행'
}
