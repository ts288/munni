const test = require('node:test')
const assert = require('node:assert/strict')
require('./helpers/register-renderer.cjs')
const { parseFlows } = require('../src/shared/plan-flow')
const { createElement } = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const { PlanFlowchart } = require('../src/renderer/PlanFlowchart')
const { fitsDiagram, layoutFlows } = require('../src/renderer/flow-layout')
const render = pipeline => renderToStaticMarkup(createElement(PlanFlowchart, pipeline)).split('flow-source')[0]

test('fields preserve order, expressions and explicit changes independently of nodes and links', () => {
  const asIs = `@diagram save | 저장
@layout flow
write | 저장
@field write | id = request.id`
  const toBe = `@diagram save | 저장
@layout flow
@field write | id = request.id | kept
@decision retry
retry added | 재시도?
@field retry | result → retry
@group 트랜잭션
write changed | 저장 | 저장소 코드
@label write | POST /save
@field write | owner = session.id | added
@end
@field write | state = draft -> ready | changed
@field write | 위치 = 이전 위치
retry -> write | 허용`
  const [view] = parseFlows({ asIs, toBe })
  assert.deepEqual(view.asIs.get('write').fields, [{ text: 'id = request.id' }])
  const node = view.toBe.get('write')
  assert.equal(node.subtitle, 'POST /save')
  assert.deepEqual(node.details, ['저장소 코드'])
  assert.deepEqual(node.fields, [
    { text: 'id = request.id', change: 'kept' },
    { text: 'owner = session.id', change: 'added' },
    { text: 'state = draft -> ready', change: 'changed' },
    { text: '위치 = 이전 위치' },
  ])
  const decision = view.toBe.get('retry')
  assert.equal(decision.decision, true)
  assert.deepEqual(decision.fields, [{ text: 'result → retry' }])
  assert.deepEqual(decision.links.map(link => link.to), ['write'])
})

test('fields work without a flow layout and stay scoped to their view and side', () => {
  const asIs = '@diagram docs | 문서\n@tree\nroot | 문서\n> entry | 항목\n@end\n@diagram other | 별도\nentry | 항목'
  const [docs, other] = parseFlows({ asIs, toBe: asIs.replace('@end', '@field entry | type = NOTE | added\n@end') })
  assert.equal(docs.toBe.get('entry').depth, 1)
  assert.equal(docs.toBe.get('entry').change, 'kept')
  assert.deepEqual(docs.toBe.get('entry').fields, [{ text: 'type = NOTE', change: 'added' }])
  assert.equal(docs.asIs.get('entry').fields, undefined)
  assert.equal(other.toBe.get('entry').fields, undefined)
  const legacy = '@flow 기존\n조회 -> 저장 | 일반'
  assert.equal(parseFlows({ asIs: legacy, toBe: legacy })[0].toBe.get('조회').fields, undefined)
})

test('fields reject unresolved references, incompatible rows, malformed text and AS-IS changes', () => {
  const base = '@diagram v | 저장\nx | 작업\n'
  for (const suffix of ['@field x', '@field | 이름', '@field x y | 값', '@field x |   | added',
    '@field x | 값 |', '@field x | 값 | unknown', '@field x | 값 | added | 더',
    '@field y | 값\n@diagram next | 구분\ny | 대상',
    '@table A | B\ny | 1 | 2\n@end\n@field y | 값',
    '@field y | 값\n@sequence A | B\ny | 1 | 2\n@end']) {
    assert.throws(() => parseFlows({ asIs: base, toBe: base + suffix }), /@field/, suffix)
  }
  for (const mark of ['added', 'changed', 'kept']) {
    assert.throws(() => parseFlows({ asIs: base + '@field x | 값 | ' + mark, toBe: base }), /TO-BE/)
  }
})

test('only annotated data rows carry marks, including when their operation is unchanged', () => {
  const asIs = '@diagram pick | 유형\n@layout flow\npick | 타입 판별 | 검사 근거\n@field pick | type = TEXT'
  const toBe = asIs + '\n@field pick | type = NOTE | added\n@field pick | title ← note | changed'
  const html = render({ asIs, toBe })
  assert.match(html, /class="flow-step kept"/)
  assert.match(html, /class="flow-key".*\+ 추가.*~ 변경/s)
  assert.match(html, /class="flow-field" data-change="added".*\+ type = NOTE/s)
  assert.match(html, /class="flow-field" data-change="changed".*~ title ← note/s)
  assert.match(html, /aria-label="타입 판별 · type = TEXT · type = NOTE 추가 · title ← note 변경 상세"/)
  assert.doesNotMatch(html, /flow-mark|검사 근거/)
  const neutral = render({ asIs, toBe: '@diagram other | 다른 뷰\nx | 값' })
  assert.match(neutral, /class="flow-field".*type = TEXT/s)
  assert.doesNotMatch(neutral, /data-change=|flow-mark/)
})

test('field mappings wrap as a unit and stay inside a group alongside a branch', () => {
  const source = `@diagram write | 저장
@layout flow
check | 생성?
@decision check
@field check | 요청 종류
edit | 편집
@group Transaction
new | 생성
@label new | PUT /files
@field new | parentId = 부모 블록 ID
@field new | key = file.id
@end
reply | 응답
check -> edit | 아니요
check -> new | 예
new -> reply
edit -> reply`
  const [p] = parseFlows({ asIs: source, toBe: source })
  for (const width of [296, 320, 380, 460, 700]) {
    const [, d] = layoutFlows(p.asIs, p.toBe, width)
    assert.ok(fitsDiagram(d, width), 'width ' + width)
    for (const step of d.steps) {
      const bottom = step.height / (step.decision ? 4 : 2)
      const half = step.width / (step.decision ? 4 : 2)
      let y = -bottom
      for (const row of step.fields) {
        assert.ok(row.y - row.height / 2 > y && row.width <= half * 2)
        y = row.y + row.height / 2
        assert.ok(y < bottom)
      }
    }
    const [create] = d.frames[0].members
    const lines = create.fields[0].lines
    assert.equal(lines.join(' '), 'parentId = 부모 블록 ID')
    if (lines.length > 1) assert.deepEqual(lines, ['parentId =', '부모 블록 ID'])
    if (width === 296) assert.equal(lines.length, 2)
    if (width === 700) assert.equal(lines.length, 1)
    assert.equal(create.subtitle.lines.join(''), 'PUT /files')
    assert.ok(d.edges.find(e => e.from === create).path.startsWith('M' + create.x + ' ' + (create.y + create.height / 2)))
  }
})

test('trees and non-graphical fallback keep rows visible without expanding evidence', () => {
  const asIs = '@diagram data | 응답\n@tree\nrecord | 레코드\n@field record | userId\n@end'
  const toBe = '@diagram large | 전체 응답\n@layout flow\n' +
    Array.from({ length: 65 }, (_, i) => 'v' + i + ' | 응답 ' + i).join('\n') +
    '\n@field v32 | expiresAt | added'
  const html = render({ asIs, toBe })
  assert.match(html, /diagram-outline.*diagram-fields.*userId/s)
  assert.match(html, /diagram-fields.*data-change="added".*추가.*expiresAt/s)
})
