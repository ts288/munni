const test = require('node:test')
const assert = require('node:assert/strict')
const { createElement } = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
require('./helpers/register-renderer.cjs')
const { parseFlows } = require('../src/shared/plan-flow')
const { PlanFlowchart } = require('../src/renderer/PlanFlowchart')
const render = pipeline => renderToStaticMarkup(createElement(PlanFlowchart, pipeline))

test('semantic IDs survive wording, relationship and order changes without diffing AS-IS', () => {
  const pair = {
    asIs: '@diagram save | 저장\nwrite | 파일 쓰기\nread | 읽기\nwrite -> read\n@diagram past | 의존성\na | 이전 저장소',
    toBe: '@diagram save | 문서 저장\n! 새 경로에서도 원본을 읽는다.\nread -> write | 재시도\nread changed | 읽기\nwrite | 파일 저장\ncopy added | 파일 저장\ncache kept | 캐시\nmisc | 표시\n@diagram ref | 문서 관계\nread added | 읽기'
  }
  const [save, old, ref] = parseFlows(pair)
  assert.equal(save.beforeTitle, '저장')
  assert.equal(save.toBe.get('write').change, 'kept')
  assert.equal(save.toBe.get('read').change, 'changed')
  assert.equal(save.toBe.get('copy').change, 'added')
  assert.equal(save.toBe.get('cache').change, 'kept')
  assert.equal(save.toBe.get('misc').change, undefined)
  assert.equal(old.toBe.size, 0)
  assert.equal(ref.asIs.size, 0)
  assert.equal(ref.toBe.get('read').change, 'added')
  const html = render(pair).split('flow-source')[0]
  assert.doesNotMatch(html.split('TO-BE')[0], /추가|변경|삭제|유지|flow-mark|added|changed|removed/)
  assert.match(html, /TO-BE.*새 경로.*변경.*유지.*추가/s)
  assert.equal((html.match(/class="diagram-next"/g) ?? []).length, 2)
})

test('groups, terminal branches, identical labels, joins and returns keep their actual endpoints', () => {
  const graph = '@diagram q | 요청\n@group 저장 경계\na | 검사 | 소유자 검증\nb | 저장\nc | 거부\n@end\nd | 완료\ne | 완료\na -> c | 오류\na -> b | 허용\nb -> d\nb -> e | 별도 경로\ne -> d\nd -> a | 다시 시도'
  const pair = { asIs: graph, toBe: graph }
  const html = render(pair).split('flow-source')[0]
  assert.match(html, /<legend>저장 경계.*소유자 검증.*오류.*거부.*허용.*저장.*다시 시도/s)
  assert.equal((html.match(/class="diagram-box/g) ?? []).length, 10)
  const links = Array.from(html.matchAll(/aria-controls="([^"]+)"/g), m => m[1])
  assert.equal(links.length, 6)
  for (const id of links) assert.equal(html.split('id="' + id + '"').length, 2)
  const old = render({ asIs: '@flow A\nX -> Y', toBe: '@flow A\n다른 문구 -> Y' })
  assert.doesNotMatch(old, /flow-mark|flow-key|삭제|추가/)
})

test('diagram validation rejects ambiguous or unresolved syntax and retains escaped source on error', () => {
  const asIs = '@diagram doc | 본문\na | <script>'
  for (const body of ['a | A\na | B', 'a | A\nb -> a', 'a | A\na -> a -> a | x',
    'x illegal | 항목', 'a added | 중복', 'id | ', 'a | A\n@end', '@group 미완성\na | A',
    'a | A\n@diagram doc | 중복\nb | B', 'a | A\na -> a | ', '@flow 기타\nb -> c']) {
    const pair = { asIs, toBe: '@diagram doc | 제목\n' + body }
    assert.throws(() => parseFlows(pair), body)
    assert.doesNotMatch(render(pair), /<script>|flow-comparison/)
  }
  assert.throws(() => parseFlows({ asIs: asIs.replace('a |', 'a changed |'), toBe: asIs }), /TO-BE/)
  assert.match(render({ asIs, toBe: asIs }), /&lt;script&gt;/)
})

test('valid sources are not limited to a suggested number of sections, steps or branches', () => {
  const chain = Array.from({ length: 85 }, (_, i) => 'n' + i).join(' -> ')
  const exits = Array.from({ length: 9 }, (_, i) => 'n0 -> end' + i).join('\n')
  const source = Array.from({ length: 13 }, (_, i) => '@flow part' + i + '\n' + (i ? 'start' : chain + '\n' + exits)).join('\n')
  const items = parseFlows({ asIs: source, toBe: source })
  assert.equal(items.length, 13)
  assert.equal(items[0].asIs.get('n0').links.length, 10)
  assert.match(render({ asIs: source, toBe: source }), /class="diagram-path".*n84/s)
})

test('the review stays visible with mixed views and identities survive nesting and wording changes', () => {
  const pair = {
    asIs: '@diagram doc | 저장\n@tree\nroot | 문서\n> p | 본문\n@end\n@table 대상 | 저장\nsave | 본문 | POST\n@end',
    toBe: '@diagram doc | 저장\n@review <생성>은 전용 요청이다.\n@tree 문서 구조\nroot | 문서\n> child added | 새 노트\n>> p changed | 하위 본문\n> next | 형제\n@end\n@table 대상 | 저장\ncreate added | 새 노트 | PUT\nsave | 일반 문단 | POST\n@end\nact | 동작\nend | 완료\nact -> end'
  }
  const [{ toBe, review }] = parseFlows(pair)
  assert.equal(review, '<생성>은 전용 요청이다.')
  assert.equal(toBe.get('p').depth, 2)
  assert.equal(toBe.get('save').change, 'kept')
  const html = render(pair).split('flow-source')[0]
  assert.match(html, /diagram-review.*&lt;생성&gt;.*AS-IS.*TO-BE.*문서 구조/s)
  assert.doesNotMatch(html.split('AS-IS')[1].split('TO-BE')[0], /diagram-tag|변경|추가|유지/)
  assert.match(html, /새 노트.*<ul>.*하위 본문.*변경.*<\/ul><\/li><li>.*형제.*PUT.*일반 문단.*유지.*POST.*diagram-next/s)
  assert.equal((html.match(/<table/g) ?? []).length, 2)
})

test('sequences keep events in time order and place the mark on the active participant', () => {
  const asIs = '@diagram orders | 주문\n@sequence A | B\nfirst | 요청 | -\nsecond | - | 성공\n@end'
  const html = render({ asIs, toBe: asIs.replace('second | - | 성공', 'second changed | - | 거절') }).split('flow-source')[0]
  assert.match(html, /diagram-time.*<th scope="col">A.*<th scope="col">B.*TO-BE.*scope="row">2.*diagram-idle.*data-column="B".*거절.*변경/s)
})

test('invalid view structure fails before publication and keeps the escaped fallback', () => {
  const asIs = '@diagram view | 확인\nn | 항목'
  const cases = ['@tree\n> x | A\n@end', '@tree\nx | A\n>> y | B\n@end',
    '@tree\nx | A\n@end\n@tree\n> y | B\n@end', '@sequence A\nx | a\n@end',
    '@table A | B\nx | a\n@end', '@sequence A | B\nx | a | b | c\n@end',
    '@table A | \nx | a | b\n@end', '@tree\n@end', '@tree\n@tree\nx | A\n@end\n@end',
    '@tree\nx | A\n@end\nx -> missing', '@table A | B\nx | a | b\nn -> x\n@end',
    '@review a\n@review b', '@group g\n@review text\nx | A\n@end']
  for (const body of cases) {
    const pair = { asIs, toBe: asIs + '\n' + body }
    assert.throws(() => parseFlows(pair), body)
    assert.doesNotMatch(render(pair), /flow-comparison/)
  }
  assert.throws(() => parseFlows({ asIs: asIs + '\n@review x', toBe: asIs }), /TO-BE/)
})

test('a tree can open another root and reach named operations without losing hierarchy or shared targets', () => {
  const source = '@diagram notes | 문서\n@table 동작 | API\ncreate | 생성 | PUT\nsave | 저장 | POST\n@end\n' +
    '@tree\none | N1\n> a | A\n> anchor | NOTE\n> b | B\ntwo | N2\n> title | T2\n>> c | C\n@end\n' +
    'anchor -> create | 최초 생성\nanchor -> two | 클릭\na -> save | 편집\nc -> save | 입력'
  const html = render({ asIs: source, toBe: source }).split('flow-source')[0]
  assert.match(html, /NOTE.*최초 생성.*클릭.*N2.*>B<.*>N2<.*>T2<.*>C<.*입력/s)
  const links = Array.from(html.matchAll(/aria-controls="([^"]+)"/g), m => m[1])
  assert.equal(links.length, 8)
  assert.equal(new Set(links).size, 6)
  for (const id of links) assert.equal(html.split('id="' + id + '"').length, 2)
  assert.doesNotMatch(html, /diagram-next/)
})

test('links keep rows in place, name an active sequence cell and never treat the next section as a destination', () => {
  const source = '@diagram review | 관계\nstart | 시작\n@tree\nfirst | 루트\n> item | 항목\n@end\n' +
    '@sequence 화면 | 서버\nevent | - | 수신\nreply | 표시 | -\n@end\n@table 대상 | 방식\nsaved | 문서 | POST\n@end\n' +
    'start -> item | 선택\nitem -> event | 전송\nitem -> first | 상위\nevent -> reply | 결과\nreply -> saved | 저장\nsaved -> start | 재시도\nsaved -> start | 재시도'
  const html = render({ asIs: source, toBe: source }).split('flow-source')[0]
  assert.match(html, /선택.*항목.*루트.*항목.*전송.*수신.*상위.*루트.*결과.*표시.*저장.*문서.*재시도.*시작/s)
  assert.doesNotMatch(html, /diagram-next|aria-controls="[^"]+">-/)
  const links = Array.from(html.matchAll(/aria-controls="([^"]+)"/g), m => m[1])
  assert.equal(links.length, 12)
  for (const id of links) assert.equal(html.split('id="' + id + '"').length, 2)
  assert.equal((html.match(/<table/g) ?? []).length, 4)
})

test('a dedicated operation branches from a record while edits converge across independent roots', () => {
  const asIs = '@diagram docs | 문서\n@tree\none | N1\n> a | A\n@end\nsave | 본문 저장 | POST\na -> save | 수정'
  const toBe = '@diagram docs | 문서\n@tree\none | N1\n> a | A\n> shortcut added | NOTE\n@end\n' +
    '@tree\ntwo added | N2\n> title | T2\n>> c | C\n@end\ncreate added | PUT | 함께 생성\nsave | 본문 저장 | POST\n' +
    'a -> save | 수정\nshortcut -> create | 처음\nshortcut -> two | 열기\nc -> save | 입력'
  const html = render({ asIs, toBe }).split('flow-source')[0].split('TO-BE')[1]
  assert.match(html, /NOTE.*처음.*PUT.*추가.*함께 생성.*열기.*N2.*<\/ul>.*N2.*T2.*C.*입력.*본문 저장.*유지.*POST/s)
  assert.equal((html.match(/PUT/g) ?? []).length, 1)
  assert.equal((html.match(/POST/g) ?? []).length, 1)
  const refs = [...html.matchAll(/aria-controls="([^"]+)"/g)].map(m => m[1])
  assert.equal(refs.length, 3)
  assert.equal(refs[0], refs[2])
  assert.notEqual(refs[0], refs[1])
  const root = html.split('id="' + refs[1] + '"')[1]
  assert.match(root, /^ tabindex="-1" class="diagram-entry">.*?<strong>N2<\/strong>/i)
})

test('graphical review separates roles from evidence and draws explicit decisions only', () => {
  const asIs = '@diagram graph | 요청\n@layout flow\nx | 요청\ns | 저장 | Repo.kt:14 · put\nx -> s'
  const toBe = '@diagram graph | 요청\n@layout flow\n@decision x\nx changed | 허용?\ns | 블록 저장 | Repo.kt:14 · put\n' +
    'e added | 거절\nx -> s | 예\nx -> e | 아니요'
  const [p] = parseFlows({ asIs, toBe })
  assert.equal(p.toBe.get('s').change, 'kept')
  assert.equal(p.toBe.get('x').decision, true)
  assert.deepEqual(p.toBe.get('s').details, ['Repo.kt:14 · put'])
  const draw = toBe => render({ asIs, toBe }).split('flow-source')[0]
  const html = draw(toBe)
  assert.match(html, /flow-switch.*AS-IS.*TO-BE.*flow-diagram/s)
  assert.match(html, /<polygon .*허용\?/s)
  assert.match(html, /role="button" tabindex="0" aria-haspopup="dialog" aria-label="블록 저장 상세"/)
  assert.doesNotMatch(html, /Repo.kt|diagram-next/)
  assert.equal((html.match(/class="flow-mark"/g) ?? []).length, 2)
  assert.doesNotMatch(draw(toBe.replace('@decision x', '')), /<polygon /)
})

test('graphic routing validates references and allows independent layouts, cycles and one-sided diagrams', () => {
  const header = '@diagram g | 본문\n@layout flow\n'
  const asIs = header + 'a | 원본'
  for (const invalid of ['@decision b', '@decision a\n@decision a', '@decision bad id', '@layout flow',
    '@layout grid', '@tree group\nb | B\n@end', '@table A | B\nb | B | C\n@end',
    '@sequence A | B\nb | B | C\n@end', '@decision']) {
    assert.throws(() => parseFlows({ asIs, toBe: asIs + '\n' + invalid }), invalid)
  }
  assert.throws(() => parseFlows({ asIs, toBe: '@diagram g | 본문\na | A\n@decision a' }))
  const [mixed] = parseFlows({ asIs, toBe: '@diagram g | 의존성\n@tree\na | 문서\n@end' })
  assert.equal(mixed.flow, 'before')
  const [p, extra] = parseFlows({ asIs, toBe: '@diagram h | 재시도\n@layout flow\na | 재시도\na -> a' })
  const { layoutFlows } = require('../src/renderer/flow-layout')
  for (const pair of [p, extra]) {
    const diagrams = layoutFlows(pair.asIs, pair.toBe, 295)
    assert.ok(diagrams.every(d => Number.isFinite(d.width)))
  }
  const [loop] = layoutFlows(extra.asIs, extra.toBe, 295)[1].edges
  assert.ok(loop.back)
  assert.match(loop.path, /H.*V.*H/)
  assert.doesNotMatch(loop.path, /[CS]/i)
})

test('flow parser keeps API captions separate from details and marks only explicit routes', () => {
  const header = '@diagram save | 저장\n@layout flow\n'
  const asIs = header + '@label save | POST /block/save\ncheck | 타입 검사\nsave | 블록 저장 | Repo.kt:7\ncheck -> save | 일반'
  const toBe = header + 'check changed | 타입 판별\nsave | 저장\n@label save | POST /block/save\n' +
    '@group Transaction\n@decision child\n@label child | PUT /{parent}/children/{child}\n' +
    'child added | 하위 노트 생성\ntitle added | 제목 생성\nchild -> title | 생성 | changed\n@end\n' +
    'check -> child | NOTE | added\ncheck -> save | 일반\nchild -> save | 기존 | kept\n' +
    '@diagram read | 조회\n@layout flow\nsave | 조회'
  const [pair, read] = parseFlows({ asIs, toBe })
  assert.equal(pair.asIs.get('save').subtitle, 'POST /block/save')
  assert.deepEqual(pair.asIs.get('save').details, ['Repo.kt:7'])
  assert.deepEqual(pair.asIs.get('check').links, [{ to: 'save', label: '일반' }])
  const graph = pair.toBe
  assert.equal(graph.get('save').subtitle, 'POST /block/save')
  assert.equal(graph.get('child').subtitle, 'PUT /{parent}/children/{child}')
  assert.equal(graph.get('child').decision, true)
  assert.equal(graph.get('child').group.title, 'Transaction')
  assert.equal(graph.get('child').group, graph.get('title').group)
  assert.equal(graph.get('save').group, undefined)
  assert.deepEqual(graph.get('check').links, [{ to: 'child', label: 'NOTE', change: 'added' }, { to: 'save', label: '일반' }])
  assert.deepEqual(graph.get('child').links.map(link => link.change), ['changed', 'kept'])
  assert.equal(read.toBe.get('save').subtitle, undefined)
})

test('flow parser rejects invalid captions and ambiguous status without changing legacy link behavior', () => {
  const plain = '@diagram g | 저장\na | 입력\nb | 처리\n'
  const source = plain + '@layout flow\n'
  const marked = 'a -> b | 검사 | added'
  for (const invalid of ['@label c | 경로', '@label a', '@label a | ', '@label a | 경로 | ',
    '@label invalid id | 경로', '@label a | 경로\n@label a | 경로', 'a -> b | 검사 | ',
    'a -> b | | changed', 'a -> b | 검사 | removed', 'a -> b | 검사 | kept | added',
    'a -> b -> a | 검사 | added', 'a -> c | 검사 | added', marked + '\n' + marked,
    marked + '\na -> b | 검사', 'a -> b | 검사 | changed\n' + marked]) {
    assert.throws(() => parseFlows({ asIs: source, toBe: source + invalid }), invalid)
  }
  for (const directive of ['@label a | 경로', marked])
    assert.throws(() => parseFlows({ asIs: source, toBe: plain + directive }), /@layout flow/)
  assert.throws(() => parseFlows({ asIs: source + marked, toBe: source }), /TO-BE/)
  assert.throws(() => parseFlows({ asIs: '@flow g\na', toBe: '@flow g\n' + marked }))
  const [legacy] = parseFlows({ asIs: plain, toBe: plain + 'a -> b | 검사\na -> b | 검사' })
  assert.deepEqual(legacy.toBe.get('a').links, [{ to: 'b', label: '검사' }])
})

test('aligned diagrams use IDs for renamed and duplicate steps without collisions at panel widths', () => {
  const { layoutFlows } = require('../src/renderer/flow-layout')
  const header = '@diagram g | 처리\n@layout flow\n'
  const [p] = parseFlows({
    asIs: header + 'first | 검사\na | 같은 이름\nb | 같은 이름\nend | 저장\nfirst -> a -> end\nfirst -> b -> end',
    toBe: header + 'first changed | 입력 확인\n@decision first\na | 처리\nb | 보류\nend | 원본 저장\n' +
      'first -> a | 즉시\nfirst -> b | 나중에\na -> end\nb -> end'
  })
  for (const width of [294, 354, 434, 960]) {
    const [left, right] = layoutFlows(p.asIs, p.toBe, width)
    const anchors = d => d.steps.map(s => [s.id, s.x - d.width / 2, s.y])
    assert.deepEqual(anchors(left), anchors(right))
    for (const diagram of [left, right]) {
      assert.ok(diagram.width <= width)
      const boxes = diagram.steps.concat(diagram.edges.map(e => e.caption).filter(Boolean))
      for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1))
        assert.ok(Math.abs(a.x - b.x) >= (a.width + b.width) / 2 || Math.abs(a.y - b.y) >= (a.height + b.height) / 2)
    }
  }
})

test('large graph fallback preserves expandable evidence and every reference', () => {
  const rows = Array.from({ length: 82 }, (_, i) => 's' + i + ' | 단계 ' + i + ' | 근거 ' + i)
  const source = '@diagram path | 처리\n@layout flow\n' + rows.join('\n') + '\n' + rows.map(r => r.split(' ')[0]).join(' -> ')
  const html = render({ asIs: source, toBe: source }).split('flow-source')[0]
  assert.match(html, /diagram-path.*상세 보기.*근거 81/s)
  assert.equal((html.match(/class="diagram-next"/g) ?? []).length, 81)
})

test('a shared save endpoint stays outside the new transaction at every panel width', () => {
  const { layoutFlows, fitsDiagram } = require('../src/renderer/flow-layout')
  const pair = {
    asIs: `@diagram save | 블록 저장과 하위 노트 생성
@layout flow
type | 블록 타입 판별
save | 블록 저장 | Controller.kt:32
@label save | POST /block/save
input | 입력값 검증
guard | 소유권 및 부모 검증
write | 저장
type -> save | 일반 블록
save -> input -> guard -> write`,
    toBe: `@diagram save | 블록 저장과 하위 노트 생성
@layout flow
type | 블록 타입 판별
first added | 최초 생성인가?
@decision first
reorder added | 위치 변경
save | 블록 저장
@label save | POST /block/save
@label reorder | 같은 노트
input changed | 입력값 검증
@label input | NOTE는 위치만
guard | 소유권 및 부모 검증
write | 저장
create added | 하위 노트 생성 요청
@label create | PUT /{parentNoteId}/children/{childNoteId}
@group Transaction
note added | 하위 노트 생성
title added | 제목 블록 생성
entry added | NOTE 블록 생성
@end
type -> save | 일반 블록
type -> first | NOTE | added
first -> reorder | 아니요
first -> create | 예
reorder -> save
save -> input -> guard -> write
create -> note -> title -> entry`
  }
  const [p] = parseFlows(pair)
  const html = render(pair).split('flow-source')[0]
  assert.match(html, /class="flow-diagram"/)
  assert.doesNotMatch(html, /diagram-path|Controller.kt/)
  assert.match(html, /class="flow-boundary" data-members="note title entry"/)
  assert.match(html, /flow-label" data-change="added".*\+ NOTE/s)
  assert.match(html, /class="flow-step changed" data-step="input"/)
  assert.match(html, /flow-subtitle.*POST.*block.*save/s)
  for (let width = 292; width <= 480; width++) {
    const [asIs, toBe] = layoutFlows(p.asIs, p.toBe, width)
    assert.ok(fitsDiagram(asIs, width) && fitsDiagram(toBe, width), 'panel ' + width)
    assert.equal(toBe.frames.length, 1)
    const [atomic] = toBe.frames
    assert.deepEqual(atomic.members.map(s => s.id), ['note', 'title', 'entry'])
    const at = id => toBe.steps.find(s => s.id === id)
    assert.ok(at('first').decision)
    assert.equal(at('save').subtitle.lines.join('').replaceAll(' ', ''), 'POST/block/save')
    assert.equal(at('create').subtitle.lines.join('').replaceAll(' ', ''), 'PUT/{parentNoteId}/children/{childNoteId}')
    const origins = id => toBe.edges.filter(e => e.to === at(id)).map(e => e.from.id).sort()
    assert.deepEqual(origins('save'), ['reorder', 'type'])
    assert.deepEqual(origins('note'), ['create'])
    assert.deepEqual(origins('title'), ['note'])
    assert.deepEqual(origins('entry'), ['title'])
    for (const id of ['save', 'input', 'guard', 'write']) {
      const node = at(id)
      assert.equal(node.x, at('save').x)
      assert.ok(node.x + node.width / 2 < atomic.x)
    }
    for (const d of [asIs, toBe]) {
      for (const { path, to } of d.edges) {
        assert.doesNotMatch(path, /NaN|undefined|[CS]/i)
        assert.ok(path.endsWith('V' + (to.y - to.height / 2 - 2)))
      }
    }
    const path = (a, b) => toBe.edges.find(e => e.from === at(a) && e.to === at(b)).path
    assert.equal(path('save', 'input'), 'M' + at('save').x + ' ' + (at('save').y + at('save').height / 2)
      + 'V' + (at('input').y - at('input').height / 2 - 2))
    // The outside bypass must turn away before the decision sends its
    // own branches left and right. They only merge at the save operation.
    const turns = d => [...d.matchAll(/Q[\d.]+ ([\d.]+) [\d.]+ \1H/g)].map(m => Number(m[1]))
    const bypass = turns(path('type', 'save'))
    const fork = turns(path('first', 'reorder'))[0]
    assert.equal(fork, turns(path('first', 'create'))[0])
    assert.ok(bypass[1] + 10 < fork && fork < bypass.at(-1))
  }
})

test('when a group would include an unrelated operation the fallback preserves its actual membership', () => {
  const source = '@diagram a | 저장\n@layout flow\n@group 한 트랜잭션\nx | A\ny | C\n@end\nb | 독립\n@label b | POST /b\nx -> b -> y'
  const html = render({ asIs: source, toBe: source.replace('x -> b -> y', 'x -> b | 별도 호출 | added\nb -> y') }).split('flow-source')[0]
  assert.match(html, /<legend>한 트랜잭션.*<strong>A.*<strong>C.*<\/fieldset>.*<strong>독립.*POST \/b/s)
  assert.match(html, /추가 · 별도 호출/)
  assert.doesNotMatch(html, /flow-boundary/)
})
