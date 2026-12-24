import type { TextRange } from '../shared/plan-comments'

export type Line = TextRange & { gap: boolean }
type Heading = TextRange & { level: number; title: string; implementation: boolean }
export interface Passage {
  heading?: Heading
  lines: Line[]
  detail: boolean
  criteria: boolean
  reviewable: boolean
}

const implementation = /^(?:implementation|구현 계획|구현)(?:$|\s*[-–—·(])/i
const context = /^(?:background|current behavior|problems?|작업 배경|배경|현재 동작|기존 동작|문제점|문제)(?:$|\s*[-–—·(])/i
const detail = /^(?:상세 구현|구현 상세|세부 구현|기술 상세|implementation details?|details?|technical details?)(?:$|\s*[-–—·(])/i
const criteria = /^(?:완료 조건|완료 기준|acceptance criteria)(?:$|\s*[-–—·(])/i
const bullet = /^\s*[-*+]\s+/
const label = /^(?:원인|영향|사례|확인|관찰|추론|가설|제안|제약|의존성|근거|예외|호환성|변경 이유|Cause|Impact|Evidence|Proposal|Inference)\s*[·:：]\s*/i

// Interpret only the plan writing conventions. Never rewrite the string used
// for review offsets, or turn arbitrary Markdown/HTML into executable markup.
export function implementationOutline(body: string, source: Line[]): Passage[] | undefined {
  const passages: Passage[] = []
  let current: Passage = { lines: [], detail: false, criteria: false, reviewable: false }
  let recognized = false, fence = '', inCriteria = false, inImplementation = false
  let separate = false
  for (const line of source) {
    const text = body.slice(line.start, line.end)
    const marker = /^\s*(```|~~~)/.exec(text)?.[1]
    if (marker) fence = fence === marker ? '' : fence || marker
    const match = !fence && /^ {0,3}(#{2,4})[ \t]+(.+?)\s*$/.exec(text)
    if (match) {
      if (current.heading || current.lines.length) passages.push(current)
      const title = match[2]
      const name = title.replace(/^\d+[.)]\s+/, '')
      const isDetail = detail.test(name)
      const isImplementation = implementation.test(name)
      const isCriteria = criteria.test(name)
      const isContext = context.test(name)
      const section = isImplementation || isCriteria || isContext
      const level = section && match[1].length < 4 ? 2 : match[1].length
      if (section || isDetail) recognized = true
      if (level === 2) {
        inCriteria = isCriteria
        inImplementation = isImplementation || isDetail
      }
      current = {
        heading: { start: line.start, end: line.end, level, title, implementation: isImplementation },
        lines: [], detail: isDetail, criteria: inCriteria || isCriteria,
        reviewable: inImplementation && !isCriteria && !isContext,
      }
      separate = false
      continue
    }
    // Each list item and labeled cause/impact is an independent review target.
    const item = !fence && (bullet.test(text) || label.test(text))
    current.lines.push({ ...line, gap: !current.lines.length || line.gap || item || separate })
    separate = !fence && label.test(text)
  }
  if (!recognized) return
  if (current.heading || current.lines.length) passages.push(current)
  return passages
}

export function paragraphPrefix(text: string) {
  const list = bullet.exec(text)?.[0] ?? ''
  const tag = label.exec(text.slice(list.length))?.[0] ?? ''
  return { list, tag }
}

// Keep hard breaks in the source. Only the display rows depend on width.
export function sourceLines(body: string): Line[] {
  const lines: Line[] = []
  for (const match of body.matchAll(/[^\r\n]+/g)) {
    if (!match[0].trim()) continue
    const start = match.index
    const prev = lines.at(-1)
    const gap = !!prev && body.slice(prev.end, start).split(/\r\n?|\n/).length > 2
    lines.push({ start, end: start + match[0].length, gap })
  }
  return lines
}
