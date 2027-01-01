import { useBoardNavigation } from './board-navigation'
import { commitIndex, issueList, latest, matches, rememberBoard, type Filter } from './issues'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { BoardEdit, CommitLink, RequestBoard, RequestGroup, RequestItem, RequestState, RequestTurn } from '../shared/requests'
import type { TerminalSession } from '../shared/types'
import type { Work } from '../shared/work'
import { Icon, IconButton } from './icons'
import { sessionState } from './workspace'

type Change = (edit: BoardEdit, done?: () => void) => void
const states = { in_progress: '진행 중', review: '확인 필요', blocked: '막힘', interrupted: '중단', completed: '완료', pending: '예정' }
const kinds = { change: '수정·구현', investigation: '조사', operation: '실행', discussion: '논의' }
const filters: Record<Filter, string> = { all: '전체', in_progress: '진행 중', review: '확인 필요', blocked: '막힘', interrupted: '중단', completed: '완료' }
const date = new Intl.DateTimeFormat('ko-KR', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })

export function useRequests(tabId: string | undefined, connected: boolean, report: (error: unknown) => void) {
  const current = useRef(tabId)
  current.current = tabId
  const [boards, setBoards] = useState<Record<string, RequestBoard>>({})
  const [error, setError] = useState('')
  const nav = useBoardNavigation(tabId)
  const { selection, filter, search, collapsed, turnId } = nav.page
  const setSelection = (id: string) => nav.update({ selection:id, turnId:undefined })
  const setFilter = (filter: Filter) => nav.update({ filter, turnId:undefined })
  const setSearch = (search: string) => nav.update({ search, turnId:undefined })
  const setCollapsed = (change: (ids: string[]) => string[]) => nav.update({ collapsed:change(collapsed), turnId:undefined })
  useEffect(() => {
    if (!tabId || !connected) return
    const id = tabId
    let active = true
    setError('')
    function refresh() {
      void window.munni.requests.show(id).then(next => {
        if (!active || next?.tabId !== id) return
        setError('')
        setBoards(prev => rememberBoard(prev, next))
      }).catch(reason => { if (active) setError(String(reason)) })
    }
    const off = window.munni.terminal.onChanged(event => {
      if (!event || (event.event === 'requests.changed' && event.tabId === tabId)) refresh()
    })
    refresh()
    return () => { active = false; off() }
  }, [tabId, connected])
  const board = tabId ? boards[tabId] : undefined
  const change: Change = (edit, done) => {
    if (!board || !connected) return
    void window.munni.requests.change({ ...edit, tabId: board.tabId, revision: board.revision }).then(next => {
      if (current.current !== next.tabId) return
      setBoards(prev => rememberBoard(prev, next))
      if (edit.action === 'createGroup') setFilter('all')
      done?.()
      if (edit.action === 'merge') setSelection(edit.target)
      if (edit.action === 'split') setSelection(next.items[0].id)
    }).catch(report)
  }
  const links = commitIndex(board)
  const target = turnId ? links.owners.get(turnId) : undefined
  const list = issueList(board, filter, search, target ? collapsed.filter(id => id !== (target.groupId ?? '')) : collapsed, target?.id ?? selection)
  if (turnId && !target) list.selected = undefined
  const selectedId = list.selected?.id
  useEffect(() => { if (selectedId && !turnId && selectedId !== selection) nav.update({selection:selectedId}) }, [selectedId,turnId,selection])
  return { board, error, change, links, nav, turnId, ...list,
    setSelection, filter, setFilter, search, setSearch, collapsed, setCollapsed }
}

type View = ReturnType<typeof useRequests>

function Status({ status }: { status: keyof typeof states }) {
  return <span className="request-state" data-state={status}>{states[status]}</span>
}

function Observations({ turn }: { turn: RequestTurn }) {
  const git = turn.git
  if (!git && !turn.test && !turn.deploy) return null
  return <span className="request-evidence">
    {git && (git.count > 0 || git.ahead || (git.head && git.head !== git.previousHead)) ? <small>종료 당시</small> : null}
    {!!git?.count && <span title="지시 종료 시점에 새로 감지된 변경">미커밋 {git.count}</span>}
    {git?.head && git.head !== git.previousHead && <span>HEAD {git.head.slice(0, 7)}</span>}
    {!!git?.ahead && <span>upstream 대비 +{git.ahead}</span>}
    {turn.test && <span data-failed={turn.test === 'failed'}>테스트 {turn.test === 'passed' ? '통과' : '실패'}</span>}
    {turn.deploy && <span data-failed={turn.deploy === 'failed'}>배포 {turn.deploy === 'deployed' ? '완료' : '실패'}</span>}
  </span>
}

function RequestCard({ item, selected, open, waiting, count }: { count: number; item: RequestItem; selected: boolean; open: () => void; waiting: boolean }) {
  const turn = latest(item)
  return <button className="request-card" data-issue={item.id} title={item.title} aria-pressed={selected} onClick={open}>
    <Status status={turn.status} />
    <strong>{item.title}</strong>
    {waiting && <span className="request-waiting">입력 대기</span>}
    <span className="row-count">지시 {item.turns.length}</span>
    <span className="row-count">커밋 {count || '—'}</span>
    <time title={date.format(turn.at)}>{date.format(turn.at)}</time>
  </button>
}

function GroupForm({ change, group, itemId, cancel }: {
  change: Change; group?: RequestGroup; itemId?: string; cancel: () => void
}) {
  const [title, setTitle] = useState(group?.title ?? '')
  const [removing, setRemoving] = useState(false)
  if (group && removing) return <div className="topic-form" role="alert">
    <span>그룹을 없애고 작업을 미분류로 옮길까요?</span>
    <button className="text-action" onClick={cancel}>취소</button>
    <button className="text-action remove-topic" onClick={() => change({ action: 'removeGroup', id: group.id })}>그룹 해제</button>
  </div>
  return <form className="topic-form" onSubmit={event => {
    event.preventDefault()
    change(group ? { action: 'renameGroup', id: group.id, title } : { action: 'createGroup', title, itemId }, cancel)
  }} onKeyDown={event => {
    if (event.key === 'Escape' && !event.nativeEvent.isComposing) cancel()
  }}>
    <input aria-label="그룹 이름" placeholder="예) 앱 화면 개선" autoFocus required maxLength={60} value={title}
      onChange={event => setTitle(event.target.value)} />
    <button className="text-action" disabled={!title.trim() || title.trim() === group?.title}>
      {group ? '저장' : itemId ? '만들고 이동' : '만들기'}</button>
    <button type="button" className="text-action" onClick={cancel}>취소</button>
    {group && <button type="button" className="text-action remove-topic" onClick={() => setRemoving(true)}>그룹 해제</button>}
  </form>
}

function ItemGroup({ item, view }: { item: RequestItem; view: View }) {
  const [creating, setCreating] = useState(false)
  if (creating) return <GroupForm itemId={item.id} change={view.change} cancel={() => setCreating(false)} />
  return <label className="request-status request-move">그룹
    <select aria-label="작업 그룹" value={item.groupId ?? ''} onChange={event => {
      const groupId = event.target.value
      if (groupId === 'new') setCreating(true)
      else view.change({ action: 'move', id: item.id, groupId: groupId || null })
    }}>
      <option value="">미분류</option>
      {view.board?.groups?.map(group => <option key={group.id} value={group.id}>{group.title}</option>)}
      <option value="new">＋ 새 그룹 만들기</option>
    </select>
  </label>
}

function Topic({ group, section, view, renderItem }: {
  group?: RequestGroup; section: View['sections'][number]; view: View; renderItem: (item: RequestItem) => ReactNode
}) {
  const [editing, setEditing] = useState(false)
  const { id, rows, all, closed } = section
  const title = group?.title ?? '미분류'
  return <section className="request-topic" aria-label={title}>
    <div className="topic-heading">
      <button className="topic-toggle" aria-expanded={!closed} disabled={!!view.search?.trim()}
        onClick={() => view.setCollapsed(old => closed ? old.filter(key => key !== id) : [...old, id])}>
        <svg width="13" height="13" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.6" fill="none" /></svg>
        <strong>{title}</strong>
        <span>{view.filter !== 'all' || view.search?.trim() ? rows.length + ' / ' : ''}{all.length}개</span>
        {(['in_progress','review','blocked','interrupted','completed'] as const).map(status => {
          const count = all.filter(item => matches(item,status)).length
          return count ? <span key={status}>{states[status]} {count}</span> : null
        })}
      </button>
      {group && !editing && <button className="text-action" aria-label={title + ' 그룹 편집'} onClick={() => setEditing(true)}>편집</button>}
    </div>
    {group && editing && <GroupForm key={group.title} change={view.change} group={group} cancel={() => setEditing(false)} />}
    {!closed && <div className="topic-items">
      {!rows.length && <p>이슈 상세에서 이 그룹으로 옮길 수 있어요.</p>}
      {rows.map(renderItem)}
    </div>}
  </section>
}

export function RequestOverview({ view, plans, openPlan, expand, connected, sessions = [] }: {
  view: View; plans: Work[]; sessions?: TerminalSession[]; openPlan: (id: string) => void; expand: () => void; connected: boolean
}) {
  const { board, items, selected, filter, change } = view
  function move(event: React.KeyboardEvent<HTMLElement>) {
    if (!(event.target instanceof HTMLElement) || !event.target.matches('.request-card')) return
    if (event.key === 'Enter') {
      event.preventDefault()
      event.target.click()
      return
    }
    const direction = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (!direction) return
    event.preventDefault()
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.request-card')]
    const row = rows[rows.indexOf(event.target as HTMLButtonElement) + direction]
    if (row?.dataset.issue) { row.focus(); view.setSelection(row.dataset.issue) }
  }
  const renderItem = (item: RequestItem) => <RequestCard key={item.id} item={item} count={view.links?.count(item.id) ?? 0} selected={item === selected}
    waiting={latest(item).status === 'in_progress' && sessions.some(s => s.id === latest(item).sessionId && sessionState(s) === 'waiting')}
    open={() => { view.setSelection(item.id); expand() }} />
  const sections = view.sections ?? issueList({ ...board!, items }, filter, '', []).sections
  const [creating, setCreating] = useState(false)
  return <section className="requests" onKeyDown={move} aria-label="워크스페이스 작업">
    <div className="request-heading"><h2>작업 기록</h2>
      <div className="request-actions">
        {(board?.enabled || items.length > 0) && <button className="text-action" disabled={!connected || creating}
          onClick={() => setCreating(true)}><Icon name="add" />새 그룹</button>}
        {board?.enabled && <button className="text-action" disabled={!connected} onClick={() => change({ action: 'record', enabled: false })}>
          자동 기록 끄기</button>}
      </div>
    </div>
    {creating && <GroupForm change={change} cancel={() => setCreating(false)} />}
    {view.error ? <p role="alert">작업 기록을 읽지 못했어요. {view.error}</p> : !board ?
      <p role="status">{connected ? '불러오는 중…' : '서버 연결을 기다리고 있어요.'}</p> : !board.enabled &&
      <div className="request-consent">
        <strong>이 워크스페이스에서 지시한 작업을 모아 볼 수 있어요.</strong>
        <p>연결된 Codex와 Claude Code가 조사·수정·실행을 시작할 때 그룹과 작업을 등록합니다. 최근 지시 500건의 작업명, 결과 요약, Git 파일명·상태와 등록한 커밋의 저장소명·SHA·제목·시각을 이 기기에 저장해요. 지시 없이 배정된 Task의 커밋은 별도로 최근 500건을 보관해요. 기록을 꺼도 이력은 남아요.</p>
        <button className="quiet-button" disabled={!connected} onClick={() => change({ action: 'record', enabled: true })}>자동 기록 켜기</button>
      </div>}
    {!!plans.length && <div className="request-plans"><span>연결된 계획 {plans.length}</span>
      {plans.map(work => <button className="request-plan" key={work.rootId} onClick={() => openPlan(work.rootId)}>
        <Icon name="tree" />{work.nodes[0].title} ↗</button>)}</div>}
    {!!items.length && <>
      <input type="search" className="issue-search" aria-label="이슈 검색" placeholder="제목, 지시, 결과 검색"
        value={view.search ?? ''} onChange={e => view.setSearch(e.target.value)} />
      <nav aria-label="작업 필터" className="request-filters">
        {(Object.keys(filters) as Filter[]).map(key => <button key={key} aria-pressed={key === filter} onClick={() => view.setFilter(key)}>
          {filters[key]} <b>{items.filter(item => matches(item,key)).length}</b></button>)}
      </nav>
    </>}
    {sections.map(section => <Topic key={section.id} group={board?.groups?.find(g => g.id === section.id)}
      section={section} view={view} renderItem={renderItem} />)}
    {!sections.length && !!items.length && <p className="request-empty">{view.search?.trim() ? '검색 결과가 없어요.' : '이 상태의 이슈가 없어요.'}</p>}
    {board?.enabled && !items.length && <div className="request-empty">
      <Icon name="context" size={24} /><strong>다음 작업부터 주제별로 모아 보여드려요.</strong>
      <p>에이전트가 코드 조사나 수정, 테스트를 시작할 때 작업이 생깁니다. 대화만으로 답할 수 있는 질문은 건너뜁니다.</p>
      <p>기록이 안 보이면 Munni 저장소에서 <code>npm run hooks:check</code>로 연결을 확인하세요.</p>
    </div>}
    {items.length > 0 && <p className="request-note">파일과 HEAD는 지시 종료 시점의 관찰값입니다. 테스트와 배포는 에이전트 보고를 표시해요.</p>}
  </section>
}

function Organize({ item, view }: { item: RequestItem; view: View }) {
  const [target, setTarget] = useState('')
  const [title, setTitle] = useState(item.title)
  const [removing, setRemoving] = useState(false)
  const id = item.id
  const others = view.items.filter(i => i.id !== id)
  return <details className="request-edit"><summary>작업 정리</summary>
    <form onSubmit={e => { e.preventDefault(); view.change({ action: 'rename', id, title }) }}>
      <input aria-label="작업 이름" value={title} maxLength={72} onChange={e => setTitle(e.target.value)} />
      <button className="text-action" disabled={!title.trim() || title === item.title}>이름 변경</button>
    </form>
    {!!others.length && <form onSubmit={e => { e.preventDefault(); view.change({ action: 'merge', id, target }) }}>
      <select aria-label="합칠 작업" value={target} onChange={e => setTarget(e.target.value)}>
        <option value="">합칠 작업 선택</option>
        {others.map(i => <option key={i.id} value={i.id}>{i.title}</option>)}
      </select><button className="text-action" disabled={!target}>합치기</button>
    </form>}
    {removing ? <div>이 기록과 지시 이력을 삭제할까요?
      <div className="request-actions"><button className="text-action" onClick={() => setRemoving(false)}>취소</button>
        <button className="text-action" onClick={() => view.change({ action: 'remove', id })}>삭제 확인</button></div></div>
      : <button className="text-action" onClick={() => setRemoving(true)}>기록 삭제</button>}
  </details>
}

export function RequestDetails({ view, commit, back, collapse, sessions, terminal, plan, create, centered, attention }: {
  commit?: (link: CommitLink) => void; back?: () => void; attention?: ReactNode
  view: View; collapse: () => void; sessions: TerminalSession[]; terminal: (id: string) => void
  plan: (id: string) => void; create: (session: TerminalSession, title: string, turnId: string) => void; centered: boolean
}) {
  const [creating, setCreating] = useState<string>()
  const item = view.selected
  const turn = item && latest(item)
  const session = sessions.find(s => s.id === turn?.sessionId && s.processStatus === 'running')
  return <aside className="sidebar detail-sidebar" onKeyDown={e => {
    if (e.key === 'Escape' && !(e.target as HTMLElement).matches('input,select,textarea')) back?.()
  }}>
    {centered && back && <button className="text-action request-back" onClick={back}>← {view.nav?.canBack ? '뒤로' : '목록으로'}</button>}
    {!centered && <div className="section-bar"><span className="region-heading">작업 상세</span>
      <IconButton icon="right" label="Hide right sidebar" onClick={collapse} /></div>}
    {attention}
    {!item || !turn ? <p className="sidebar-empty">{view.turnId ? '원래 지시가 삭제되었거나 보관 기간이 지났어요.' : '작업을 선택하면 지시와 결과가 최신순으로 표시됩니다.'}</p> :
      <div key={item.id} className="request-inspector" tabIndex={-1}>
        <h2>{item.title}</h2>
        {turn.status === 'review' && !turn.summary && <p>응답이 끝났지만 완료 여부는 확인되지 않았어요.</p>}
        <div className="request-actions">
          {session && <button className="text-action" onClick={() => terminal(session.id)}><Icon name="terminal" />터미널 열기</button>}
          {turn.taskId && sessions.some(s => s.taskId === turn.taskId) ?
            <button className="text-action" onClick={() => plan(turn.taskId!)}>계획 상세</button> :
            session && !session.taskId && (creating === item.id ? <div>
              <p>이 이름으로 Task를 만들고 해당 터미널에 연결합니다. 계획은 에이전트에게 따로 요청할 수 있어요.</p>
              <div className="request-actions"><button className="text-action" onClick={() => setCreating(undefined)}>취소</button>
                <button className="text-action" onClick={() => { setCreating(undefined); create(session, item.title, turn.id) }}>만들고 연결</button></div>
            </div> : <button className="text-action" onClick={() => setCreating(item.id)}>계획용 Task 만들기</button>)}
        </div>
        <h3>지시 이력 · {item.turns.length}</h3>
        <ol className="request-history">{[...item.turns].reverse().map((t, i) => <li key={t.id} data-turn={t.id} className={view.turnId === t.id ? 'target-turn' : undefined}>
          <div className="request-meta">{i === 0 && <b>최근</b>}<time>{date.format(t.at)}</time><span>{t.provider} · {kinds[t.kind]}</span></div>
          <strong>요청 · {t.subject}</strong>
          {t.reason && <p>변경 이유 · {t.reason}</p>}
          {t.summary && <p>결과 · {t.summary}</p>}
          {t.verification && <p>검증 · {t.verification}</p>}
          <Status status={t.status} />
          <Observations turn={t} />
          <div className="turn-commits">
            {view.links?.byTurn.get(t.id)?.map(link => <button key={link.repoId + link.sha} data-link={link.repoId+link.sha} title={link.sha} onClick={()=>commit?.(link)}>
              {link.repository} · <code>{link.sha.slice(0,7)}</code> {link.title}
            </button>) ?? '등록된 커밋 없음'}
          </div>
          {t.git && <details><summary>지시 종료 당시 Git · {t.git.branch || 'HEAD'} · {t.git.head?.slice(0, 7) || '커밋 없음'}</summary>
            <p>종료 시 새로 감지된 미커밋 파일 {t.git.count}개</p>
            {t.git.files.map(file => <code key={file}>{file}</code>)}
            {t.git.count > t.git.files.length && <p>외 {t.git.count - t.git.files.length}개</p>}
            <p>이미 수정 중이던 파일은 제외하며 같은 폴더의 다른 작업이 포함될 수 있어요.</p>
          </details>}
          {t.id !== item.turns[0].id && <button className="text-action" onClick={() => view.change({ action: 'split', id: item.id, turnId: t.id })}>여기부터 분리</button>}
        </li>)}</ol>
        <ItemGroup key={item.id} item={item} view={view} />
        <label className="request-status">작업 상태
          <select value={turn.status} onChange={e => view.change({ action: 'status', id: item.id, status: e.target.value as RequestState })}>
            {(['in_progress', 'review', 'blocked', 'completed', 'interrupted'] as const).map(s =>
              <option key={s} value={s} disabled={s === 'in_progress'}>{states[s]}</option>)}
          </select></label>
        <Organize key={item.id + item.title} item={item} view={view} />

      </div>}
  </aside>
}
