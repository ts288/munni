import { useState, type ReactNode } from 'react'
import { commentRange, testQuote, trimRange, type TextRange } from '../shared/plan-comments'
import type { Plan, PlanComment, TestPlan } from '../shared/plan'
import type { PlanSection } from '../shared/plan-sections'
import type { TerminalSession } from '../shared/types'
import { Icon, IconButton } from './icons'
import { PlanFlowchart } from './PlanFlowchart'
import { PlanProse, type ProseNote } from './PlanProse'
import { acknowledgeChanges, deliverFeedback, reviewKey, updateReview, useFeedback, type ReviewState } from './plan-feedback'
import { removedMarks, reviewMarks, testContent, type ReviewMark } from './plan-changes'

function ChangeHistory({ marks, current, onRead }: { marks: ReviewMark[]; current?: string; onRead: () => void }) {
  const removed = marks.every(m => !m.changed?.length)
  return <details className="review-change" onToggle={event => { if (event.currentTarget.open) onRead() }}>
    <summary>{removed ? '삭제 내역' : '변경 내역'}{marks.length > 1 && ' · 의견 ' + marks.length + '개'}</summary>
    {marks.map(({ comment, location }, index) => <div className="change-comparison" key={index}>
      <strong>이전 계획 · Rev. {comment.revision}{location && ' · ' + location}</strong>
      <blockquote>{comment.section.startsWith('test/') ? testContent(comment.quote) : comment.quote}</blockquote>
      <strong>내 의견</strong>
      <p>{comment.body}</p>
    </div>)}
    {current && <div className="change-comparison"><strong>현재 테스트 계획</strong><p>{testContent(current)}</p></div>}
  </details>
}

export function usePlanReview(plan: Plan, main: TerminalSession[], open: (id: string) => void) {
  const { review, sending, unsaved } = useFeedback(plan.id)
  const [recipient, setRecipient] = useState('')
  const [confirm, setConfirm] = useState<{ id: string; revision: number }>()
  const [deleting, setDeleting] = useState(false)
  const busy = sending || deleting
  const [error, setError] = useState('')
  const [submitted, setSubmitted] = useState('')
  const target = main.length === 1 ? main[0] : main.find(s => s.id === recipient)
  const { draft, comments, sent } = review

  function update(changes: Partial<ReviewState>) {
    updateReview(plan.id, changes)
    setError('')
    setSubmitted('')
  }

  function begin(section: PlanSection, selection: TextRange) {
    if (busy || draft) return
    setConfirm(undefined)
    const range = trimRange(section.body, selection)
    if (!range) return
    const quote = section.body.slice(range.start, range.end)
    // Keep the surrounding lines locally for matching after edits. The CLI
    // still receives only the exact selection and the reviewer's message.
    update({ sources: { ...review.sources, [section.id]: section.body },
      draft: { section: section.id, title: section.title, revision: plan.revision, quote, range, body: '' } })
  }

  async function send() {
    if (busy || !target || !comments.length || draft) return
    setConfirm(undefined)
    setError('')
    try {
      await deliverFeedback([{
        taskId: plan.taskId, planId: plan.id, revision: plan.revision, sessionId: target.id, comments,
      }])
      setSubmitted(target.id)
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      setError(text.includes('Unknown terminal server method')
        ? '현재 터미널 서버는 검토 요청을 지원하지 않아요. 작업을 마친 후 서버를 업데이트해 주세요.'
        : text.replace(/^Error invoking remote method '[^']+': Error: /, ''))
    }
  }

  function history(key: string, marks: ReviewMark[], current?: string) {
    return <ChangeHistory key={key} marks={marks} current={current}
      onRead={() => acknowledgeChanges(marks.map(mark => reviewKey(plan.id, sent, mark)))} />
  }

  function annotations(section: string, text: string) {
    const anchor = (item: PlanComment) => {
      if (item.section !== section || (section.startsWith('test/') && item.quote !== text)) return
      return commentRange(text, item)
    }
    const highlight = draft && anchor(draft)
    const notes: ProseNote[] = []
    const groups = new Map<number, ReviewMark[]>()
    for (const mark of reviewMarks(plan, sent, section, text)) {
      if (!mark.end) continue
      if (mark.changed) {
        const group = groups.get(mark.end) ?? []
        group.push(mark)
        groups.set(mark.end, group)
      } else if (!mark.batch.seen?.includes(mark.index)) {
        notes.push({ end: mark.end, content:
          <details className="inline-note sent-note" key={'sent-' + sent.indexOf(mark.batch) + '-' + mark.index}>
            <summary>전달한 의견 · 수정 대기</summary><p>{mark.comment.body}</p>
          </details> })
      }
    }
    for (const [end, marks] of groups) {
      notes.push({ end, changed: marks.flatMap(m => m.changed ?? []), content:
        history('change-' + section + '-' + end, marks, section.startsWith('test/') ? text : undefined) })
    }
    comments.forEach((item, index) => {
      const range = anchor(item)
      if (range && (index !== review.editing || !highlight)) notes.push({ end: range.end, content:
        <div className="inline-note" key={'note-' + index}>
          <div className="review-actions">
            <strong>{item.revision === plan.revision ? '내 의견' : '이전 버전 의견'}</strong>
            {actions(item, index)}
          </div>
          <p>{item.body}</p>
        </div> })
    })
    if (highlight) notes.push({ end: highlight.end, content: composer() })
    return { highlight, notes }
  }

  function prose(section: PlanSection, overview?: ReactNode) {
    const flowchart = section.pipeline && <PlanFlowchart {...section.pipeline} />
    if (!section.body) {
      const removed = reviewMarks(plan, sent, section.id, '').filter(mark => mark.changed)
      return <><h4 className="plan-kicker">Implementation</h4>
        {flowchart ?? <p className="reason">아직 작성된 구현 계획이 없어요.</p>}
        {!!removed.length && history(section.id, removed)}</>
    }
    const { highlight, notes } = annotations(section.id, section.body)
    return <PlanProse title={section.title} body={section.body} overview={overview} flowchart={flowchart}
      disabled={!!draft || busy} begin={range => begin(section, range)} highlight={highlight} notes={notes} />
  }

  async function removeTest(test: TestPlan) {
    if (busy || draft || confirm?.id !== test.id || confirm.revision !== plan.revision) return
    setDeleting(true)
    setError('')
    try {
      await window.munni.plans.removeTest({
        taskId: plan.taskId, planId: plan.id, revision: plan.revision, testId: test.id,
      })
      update({ comments: comments.filter(c => c.section !== 'test/' + test.id) })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message.replace(/^Error invoking remote method '[^']+': Error: /, ''))
    } finally {
      setConfirm(undefined)
      setDeleting(false)
    }
  }

  function testRow(test: TestPlan, content: ReactNode) {
    const section = 'test/' + test.id
    const quote = testQuote(test)
    const { notes } = annotations(section, quote)
    const confirming = confirm?.id === test.id && confirm.revision === plan.revision
    return <div key={test.id} className="review-test" data-revised={notes.some(n => n.changed) || undefined}>
      {content}
      <div className="test-actions">
        <IconButton icon="add" label={'테스트에 의견 추가 · ' + test.name} disabled={busy || !!draft}
          onClick={() => {
            setConfirm(undefined)
            update({ draft: { section, title: '테스트 계획 수정 · ' + test.name, quote, revision: plan.revision, body: '' } })
          }} />
        <IconButton icon="trash" label={'계획에서 테스트 삭제 · ' + test.name} disabled={busy || !!draft}
          onClick={() => setConfirm(confirming ? undefined : { id: test.id, revision: plan.revision })} />
      </div>
      {confirming && <div className="test-remove">
        <p>이 테스트를 계획에서 삭제하면 다음 실행에서 제외돼요. 기존 실행 기록은 유지돼요.</p>
        {plan.status === 'confirmed' && <p>변경된 계획은 초안으로 돌아가요.</p>}
        {comments.some(c => c.section === section) && <p>아직 보내지 않은 이 테스트의 의견도 삭제돼요.</p>}
        <div className="review-actions">
          <button type="button" disabled={busy} onClick={() => setConfirm(undefined)}>취소</button>
          <button type="button" className="confirm-remove" disabled={busy} onClick={() => void removeTest(test)}>
            <Icon name="trash" size={14} />계획에서 삭제
          </button>
        </div>
      </div>}
      {notes.map(note => note.content)}
    </div>
  }

  // A draft may belong to another tab, a different worker or an earlier version.
  function unplacedDraft(tests: TestPlan[], sections: PlanSection[] = []) {
    if (!draft) return null
    if (tests.some(t => draft.section === 'test/' + t.id && testQuote(t) === draft.quote)) return null
    if (sections.some(s => s.id === draft.section && commentRange(s.body, draft))) return null
    return composer()
  }

  function note(comment: PlanComment) {
    return <div className="plan-note">
      <div className="plan-meta">{comment.title} · Rev. {comment.revision}
        {comment.revision !== plan.revision && <span>이전 버전</span>}</div>
      <blockquote>{comment.quote}</blockquote>
      {comment.body && <p>{comment.body}</p>}
    </div>
  }

  function composer() {
    if (!draft) return null
    const cancel = () => update({ draft: undefined, editing: undefined })
    return <form key="draft" className="plan-comment" onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return
      event.preventDefault()
      event.stopPropagation()
      cancel()
    }} onSubmit={event => {
      event.preventDefault()
      if (!draft.body.trim()) return
      const next = [...comments]
      next[review.editing ?? next.length] = { ...draft, body: draft.body.trim() }
      update({ draft: undefined, editing: undefined, comments: next })
    }}>
      {note({ ...draft, body: '' })}
      <textarea aria-label={draft.section.startsWith('test/') ? '테스트 의견' : '계획 의견'} autoFocus rows={3} placeholder="질문이나 수정할 내용을 적어 주세요"
        onKeyDown={event => {
          if (event.key !== 'Enter' || !event.metaKey || event.shiftKey || event.altKey || event.ctrlKey) return
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          event.preventDefault()
          if (!event.repeat && draft.body.trim()) event.currentTarget.form?.requestSubmit()
        }}
        value={draft.body} onChange={event => update({ draft: { ...draft, body: event.target.value } })} />
      <div className="review-actions">
        <button type="button" className="text-action" onClick={cancel} aria-keyshortcuts="Escape" title="취소 (Esc)">취소</button>
        <button className="primary-button" type="submit" disabled={!draft.body.trim()}
          aria-keyshortcuts="Meta+Enter" title="의견 추가 (⌘ Enter)">의견 추가</button>
      </div>
    </form>
  }

  function actions(comment: PlanComment, index: number) {
    return <span className="review-actions">
      <button type="button" className="text-action" disabled={busy || !!draft}
        onClick={() => update({ draft: comment, editing: index })}>수정</button>
      <button type="button" className="text-action" disabled={busy || !!draft}
        onClick={() => update({ comments: comments.filter(c => c !== comment) })}>삭제</button>
    </span>
  }

  function list(items: PlanComment[], editable = false) {
    return items.map((comment, index) => <div className="review-entry" key={index}>
      {note(comment)}
      {editable && actions(comment, index)}
    </div>)
  }

  const toolbar = comments.length || submitted || error || unsaved ? <div className="review-toolbar">
    {!!comments.length && <>
      <div className="review-actions">
        <details><summary>의견 {comments.length}개</summary>{list(comments, true)}</details>
        <button type="button" className="primary-button" disabled={busy || !!draft || !target}
          onClick={() => void send()}>{sending ? '전달 중…' : '검토 요청'}</button>
      </div>
      {!main.length && <p>메인 Task에 연결된 Codex 또는 Claude가 필요해요.</p>}
      {main.length > 1 && <select aria-label="메인 에이전트" value={target?.id ?? ''} onChange={e => setRecipient(e.target.value)}>
        <option value="">메인 터미널 선택</option>
        {main.map(s => <option key={s.id} value={s.id}>{s.agent} · {s.name} · {s.paneId.slice(0, 6)}</option>)}
      </select>}
      {comments.some(c => c.revision !== plan.revision) && <p>이전 버전의 의견이 있어요. 보내기 전에 인용문을 확인해 주세요.</p>}
    </>}
    {unsaved && <p role="alert">검토 의견을 저장하지 못했어요. 창을 닫기 전에 내용을 복사해 주세요.</p>}
    {error && <p role="alert">{error}</p>}
    {submitted && <div role="status">검토 요청 전달됨
      <button type="button" className="text-action" onClick={() => open(submitted)}>메인 터미널 열기</button>
    </div>}
  </div> : null

  return {
    toolbar, prose, testRow, unplacedDraft,
    removed: removedMarks(plan, sent).map(mark => <div className="removed-review"
      key={sent.indexOf(mark.batch) + '-' + mark.index}>
      <span>삭제됨 · {mark.comment.title}</span>{history(mark.comment.section, [mark])}
    </div>),
    history: !!sent.length && <details><summary>전달한 검토 요청 · {sent.length}</summary>
      {sent.map((batch, i) => <details key={i}>
        <summary>Rev. {batch.revision} · 의견 {batch.comments.length}개</summary>
        {list(batch.comments)}
      </details>)}
    </details>,
  }
}
