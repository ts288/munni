import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import type { TextRange } from '../shared/plan-comments'
import { IconButton } from './icons'
import { implementationOutline, paragraphPrefix, sourceLines, type Line, type Passage } from './implementation-outline'

export { sourceLines } from './implementation-outline'

// A blank line separates paragraphs. Key each button by the first source
// offset so reflow can never change which text it quotes.
export function paragraphStarts(lines: Line[]) {
  const starts = new Map<number, { range: TextRange; number: number }>()
  let range: TextRange | undefined
  for (const { start, end, gap } of lines) {
    if (!range || gap) {
      range = { start, end }
      starts.set(start, { range, number: starts.size + 1 })
    } else {
      range.end = end
    }
  }
  return starts
}

// Use the browser's own wrapping, including proportional fallback fonts for
// Korean. Find breaks by binary search instead of measuring every character.
function measureRows(host: HTMLElement, body: string, lines: Line[]) {
  const probe = document.createElement('div')
  probe.className = 'prose-measure'
  probe.setAttribute('aria-hidden', 'true')
  const nodes = lines.map(({ start, end }) => {
    const row = document.createElement('div')
    const text = document.createTextNode(body.slice(start, end))
    row.append(text)
    probe.append(row)
    return text
  })
  host.append(probe)
  try {
    const range = document.createRange()
    const height = parseFloat(getComputedStyle(host).lineHeight)
    if (!probe.clientWidth || !range.getBoundingClientRect || !height) return lines
    const rows: Line[] = []
    nodes.forEach((node, i) => {
      const line = lines[i]
      if (node.parentElement!.offsetHeight < height * 1.5) {
        rows.push(line)
        return
      }
      function top(at: number) {
        range.setStart(node, at)
        range.setEnd(node, at + 1)
        return range.getBoundingClientRect().top
      }
      for (let offset = 0; offset < node.length;) {
        const boundary = top(offset) + height / 2
        let low = offset + 1
        let high = node.length
        while (low < high) {
          const mid = Math.floor((low + high) / 2)
          if (top(mid) < boundary) low = mid + 1
          else high = mid
        }
        rows.push({ start: line.start + offset, end: line.start + low, gap: !offset && line.gap })
        offset = low
      }
    })
    return rows
  } finally {
    probe.remove()
  }
}

// A captured pointer stays on the + button, even over the text or gutter.
// Hit-test paragraph tops so wraps and inline notes never become boundaries.
export function paragraphDragRange(host: HTMLElement, paragraphs: ReturnType<typeof paragraphStarts>,
  anchor: TextRange, clientY: number): TextRange {
  const rows = [...host.querySelectorAll<HTMLElement>('[data-paragraph-start], [data-review-boundary]')]
  const at = rows.findIndex(row => Number(row.dataset.paragraphStart) === anchor.start)
  if (at < 0) return anchor
  // A quote is one contiguous range in the saved source. Do not silently
  // include folded details or read-only sections in either direction.
  let target = anchor
  const direction = clientY < rows[at].getBoundingClientRect().top ? -1 : 1
  for (let i = at + direction; i >= 0 && i < rows.length; i += direction) {
    const row = rows[i]
    if (row.dataset.paragraphStart === undefined || row.closest?.('details:not([open])')) break
    const top = row.getBoundingClientRect().top
    if (direction > 0 && top > clientY) break
    target = paragraphs.get(Number(row.dataset.paragraphStart))!.range
    if (direction < 0 && top <= clientY) break
  }
  return { start: Math.min(anchor.start, target.start), end: Math.max(anchor.end, target.end) }
}

export interface ProseNote {
  end: number
  content: ReactNode
  changed?: TextRange[]
}

interface Props {
  title: string
  body: string
  disabled: boolean
  highlight?: TextRange
  begin: (range: TextRange) => void
  notes: ProseNote[]
  overview?: ReactNode
  flowchart?: ReactNode
}

function richText(text: string) {
  const { list, tag } = paragraphPrefix(text)
  const rest = text.slice(list.length + tag.length)
  return <>
    {list && <span className="prose-bullet">• </span>}
    {tag && <strong className="prose-label">{tag}</strong>}
    {rest.split(/(`[^`]+`)/g).map((part, i) =>
      i % 2 ? <code key={i}>{part.slice(1, -1)}</code> : part)}
  </>
}

export function PlanProse({ title, body, begin, disabled, highlight, notes, overview, flowchart }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const lines = useMemo(() => sourceLines(body), [body])
  const outline = useMemo(() => implementationOutline(body, lines), [body, lines])
  const implementation = outline?.find(part => part.heading?.implementation)
  const paragraphs = useMemo(() => paragraphStarts(
    outline?.flatMap(p => p.reviewable ? p.lines : []) ?? lines,
  ), [outline, lines])
  const [expanded, setExpanded] = useState(new Set<number>())
  const details = outline?.filter(p => p.detail) ?? []
  const editing = (part: Passage) => !!highlight && !!part.heading &&
    highlight.end > part.heading.start && highlight.end <= (part.lines.at(-1)?.end ?? part.heading.end)
  const isOpen = (part: Passage) => expanded.has(part.heading!.start) || editing(part)
  const allOpen = details.every(isOpen)
  const [layout, setLayout] = useState<{ source: Line[]; rows: Line[] }>()
  const rows = layout?.source === lines ? layout.rows : lines
  useLayoutEffect(() => {
    // Structured paragraphs wrap natively. Only legacy plans have old
    // review notes anchored to individual soft-wrapped display rows.
    if (outline) return
    const element = host.current!
    let width = 0
    let active = true
    const measure = (force = false) => {
      if (!active || !element.clientWidth || (!force && width === element.clientWidth)) return
      width = element.clientWidth
      setLayout({ source: lines, rows: measureRows(element, body, lines) })
    }
    measure()
    const observer = new ResizeObserver(() => measure())
    observer.observe(element)
    if (document.fonts?.status === 'loading') void document.fonts.ready.then(() => measure(true))
    return () => { active = false; observer.disconnect() }
  }, [body, lines, outline, !!overview])

  const [preview, setPreview] = useState<TextRange>()
  const selected = highlight ?? preview
  const changes = notes.flatMap(note => note.changed ?? [])
  const revised = (start: number, end: number) => changes.some(r => r.start < end && r.end > start)

  function drag(event: PointerEvent<HTMLButtonElement>, anchor: TextRange) {
    if (disabled || !event.isPrimary || !event.currentTarget.hasPointerCapture(event.pointerId)) return
    const range = paragraphDragRange(host.current!, paragraphs, anchor, event.clientY)
    if (event.type === 'pointerup') {
      setPreview(undefined)
      begin(range)
    } else if (preview?.start !== range.start || preview.end !== range.end) {
      setPreview(range)
    }
  }

  function renderLine({ start, end, gap }: Line) {
    const paragraph = paragraphs.get(start)
    const from = selected && Math.max(start, selected.start)
    const to = selected && Math.min(end, selected.end)
    return <div key={start} className={'plan-line' + (gap ? ' paragraph-start' : '')}
      data-paragraph-start={paragraph && start}>
      {paragraph && <IconButton icon="add" label={'문단에 의견 추가 · ' + title + ' ' + paragraph.number}
        title="클릭하면 이 문단에, 드래그하면 여러 문단에 의견을 달 수 있어요."
        disabled={disabled}
        onPointerDown={event => {
          if (disabled || !event.isPrimary || event.button !== 0) return
          event.preventDefault()
          event.currentTarget.setPointerCapture(event.pointerId)
          setPreview(paragraph.range)
        }}
        onPointerMove={event => drag(event, paragraph.range)}
        onPointerUp={event => drag(event, paragraph.range)}
        onPointerCancel={() => setPreview(undefined)}
        onLostPointerCapture={() => setPreview(undefined)}
        onClick={event => {
          // Keyboard and assistive activation have no pointerup.
          if (event.detail === 0) begin(paragraph.range)
        }} />}
      <span className="plan-line-text" data-revised={revised(start, end) || undefined}>{from !== undefined && to !== undefined && from < to
        ? <>{body.slice(start, from)}<mark>{body.slice(from, to)}</mark>{body.slice(to, end)}</>
        : outline ? richText(body.slice(start, end)) : body.slice(start, end)}</span>
      {notes.filter(note => note.end > start && note.end <= end).map(note => note.content)}
    </div>
  }

  function passage(part: Passage, index: number) {
    const { heading, lines, criteria } = part
    const content = lines.map(renderLine)
    if (!heading) return <div key={index} data-review-boundary>{content}</div>
    const { start, end, level, title } = heading
    const headingNotes = notes.filter(n => n.end > start && n.end <= end).map(n => n.content)
    if (part.detail) {
      const inside = notes.filter(n => n.end > start && n.end <= (lines.at(-1)?.end ?? end))
      const count = inside.filter(n => !n.changed).length
      const changed = inside.some(n => n.changed) || revised(start, lines.at(-1)?.end ?? end)
      return <details key={start} className="prose-detail" open={isOpen(part)}
        data-review-boundary={!part.reviewable || undefined}>
        <summary onClick={event => {
          event.preventDefault()
          if (editing(part)) return
          setExpanded(prev => {
            const next = new Set(prev)
            if (next.has(start)) next.delete(start)
            else next.add(start)
            return next
          })
        }}>{title}{changed && <span className="revision-label">변경됨</span>}{!!count && <span>의견 {count}</span>}</summary>
        {headingNotes}{content}
      </details>
    }
    const Tag = level === 2 ? 'h4' : level === 3 ? 'h5' : 'h6'
    return <section key={start} className={'prose-section level-' + level + (criteria ? ' criteria' : '')}
      data-review-boundary={!part.reviewable || undefined}>
      <Tag data-revised={revised(start, end) || undefined}>{title}</Tag>
      {headingNotes}
      {part === implementation && flowchart}
      {content}
    </section>
  }

  if (!outline) {
    const original = <div ref={host} className="plan-prose">{rows.map(renderLine)}</div>
    return <>
      <h4 className="plan-kicker">Implementation</h4>
      {flowchart}
      {overview ? <>{overview}
        <details className="prose-original" open={!!highlight || !!notes.length}>
          <summary>상세 구현 원문 · {paragraphs.size}문단</summary>
          {original}
        </details>
      </> : original}
    </>
  }
  const sections = outline.map(passage)
  // Some saved plans omit the implementation heading. Add a display-only
  // section without changing the source offsets used by review comments.
  if (flowchart && !implementation) {
    const before = outline.findIndex(part => part.detail || part.criteria)
    sections.splice(before < 0 ? sections.length : before, 0,
      <section key="flow" className="prose-section level-2"><h4>구현 계획</h4>{flowchart}</section>)
  }
  return <div ref={host} className="plan-prose prose-outline">
    {details.length > 1 && <div className="prose-tools">
      <button type="button" className="text-action" disabled={!!highlight}
        onClick={() => setExpanded(new Set(allOpen ? [] : details.map(p => p.heading!.start)))}>
        {allOpen ? '상세 모두 접기' : '상세 모두 펼치기'}
      </button>
    </div>}
    {sections}
  </div>
}
