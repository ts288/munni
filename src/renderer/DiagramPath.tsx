import { useId, type ReactNode } from 'react'
import type { FlowNode, Graph, Link, ViewGroup } from '../shared/plan-flow'

const status = { added: '추가', changed: '변경', kept: '유지' }

interface Item { id: string; node: FlowNode; relations?: ReactNode }
interface TreeItem extends Item { children: TreeItem[] }

function outline(items: Item[]) {
  const roots: TreeItem[] = []
  const levels = [roots]
  for (const item of items) {
    const depth = item.node.depth ?? 0
    const children: TreeItem[] = []
    levels[depth].push({ ...item, children })
    levels[depth + 1] = children
  }
  return roots
}

function Fields({ node }: { node: FlowNode }) {
  if (!node.fields?.length) return null
  return <div className="diagram-fields">
    {node.fields.map(({ text, change }, i) => <div data-change={change} key={i}>
      {change && change !== 'kept' && <span className="diagram-tag">{status[change]}</span>}
      {text}
    </div>)}
  </div>
}

function TreeRows({ rows }: { rows: TreeItem[] }) {
  return <ul>{rows.map(({ id, node, children, relations }) => <li key={id}>
    <div id={id} tabIndex={-1} className="diagram-entry">
      <div className={'diagram-item ' + (node.change ?? '')}>
        <strong>{node.name}</strong>
        {node.change && node.change !== 'kept' && <span className="diagram-tag">{status[node.change]}</span>}
        <Fields node={node} />
        {node.details?.map((text, i) => <span className="diagram-value" key={i}>{text}</span>)}
      </div>
      {relations}
    </div>
    {children.length > 0 && <TreeRows rows={children} />}
  </li>)}</ul>
}

function Grid({ group, items, width }: { width?: number; group: Extract<ViewGroup, { columns: string[] }>; items: Item[] }) {
  const time = group.kind === 'sequence'
  const count = group.columns.length
  const stacked = width !== undefined && width < count * 100 + (time ? 25 : 0) + 18
  return <table className={'diagram-grid' + (time ? ' diagram-time' : '') +
    (count === 2 ? ' pair' : '') + (stacked ? ' stacked' : '')}>
    <thead><tr>
      {time && <th scope="col" aria-label="시간 순서">↓</th>}
      {group.columns.map((name, i) => <th scope="col" key={i}>{name}</th>)}
    </tr></thead>
    <tbody>{items.map(({ id, node, relations }, i) => {
      const cells = [node.name, ...(node.details ?? [])]
      const mark = time ? Math.max(0, cells.findIndex(value => value !== '-')) : 0
      return <tr id={id} key={id} tabIndex={-1} className={node.change}>
        {time && <th scope="row">{i + 1}</th>}
        {cells.map((value, index) => <td key={index} data-column={group.columns[index]}>
          {time && value === '-' ? <span className="diagram-idle" aria-label="없음" /> :
            <span>{value}</span>}
          {index === mark && node.change && <span className="diagram-tag">{status[node.change]}</span>}
          {index === mark && relations}
        </td>)}
      </tr>
    })}</tbody>
  </table>
}

function Box({ node, id }: { node: FlowNode; id: string }) {
  const details = node.details?.map((text, i) => <div className="diagram-detail" key={i}>{text}</div>)
  return <div id={id} tabIndex={-1} className={'diagram-box ' + (node.change ?? '')}>
    <div className="diagram-name">
      <strong>{node.name}</strong>
      {node.change && <span>{status[node.change]}</span>}
    </div>
    {node.subtitle && <div className="diagram-detail">{node.subtitle}</div>}
    <Fields node={node} />
    {node.decision !== undefined && details?.length
      ? <details><summary>상세 보기</summary>{details}</details>
      : details}
  </div>
}

function isRow(node: FlowNode) {
  return node.group && node.group.kind !== 'group'
}

function destinationName(node: FlowNode) {
  if (node.group?.kind !== 'sequence' || node.name !== '-') return node.name
  return node.details?.find(cell => cell !== '-') ?? node.group.columns.join(' · ')
}

// Keep a terminal branch beside its source when it belongs to that source
// alone. A shared destination or a loop gets a navigable reference instead.
// Never imply an edge just because two nodes are adjacent.
function rows(graph: Graph) {
  const incoming = new Map<string, number>()
  for (const node of graph.values()) for (const { to } of node.links) {
    incoming.set(to, (incoming.get(to) ?? 0) + 1)
  }
  const exits = new Set<string>()
  for (const node of graph.values()) {
    if (node.links.length < 2) continue
    for (const { to } of node.links) {
      const target = graph.get(to)!
      // Never detach a row, even when its children are implicit in @tree.
      if (isRow(target) || target.links.length || incoming.get(to) !== 1) continue
      if (target.group === node.group || (node.group?.kind === 'tree' && !target.group)) exits.add(to)
    }
  }
  const spine = [...graph].filter(([id]) => !exits.has(id))
  return spine.map(([id, node], i) => {
    const next = spine[i + 1]?.[0]
    const down = next && !isRow(node) && !isRow(graph.get(next)!)
      ? node.links.find(link => link.to === next) : undefined
    const branches = node.links.filter(link => link !== down)
    return { id, node, down, branches, exits }
  })
}

function linkText(link: Link) {
  return link.change && link.change !== 'kept' ? status[link.change] + ' · ' + link.label : link.label
}

export function DiagramPath({ graph, width }: { graph: Graph; width?: number }) {
  const prefix = useId()
  function route(link: Link, leaf: boolean, compact = false) {
    const target = graph.get(link.to)!
    const id = prefix + '-' + link.to
    return <div className={compact ? 'diagram-relation' : 'diagram-branch'}>
      <span className="diagram-condition" data-change={link.change}>{linkText(link)}</span>
      {leaf ? <Box node={target} id={id} /> :
        <button type="button" className="diagram-jump" aria-controls={id}
          onClick={() => {
            const box = document.getElementById(id)
            box?.focus({ preventScroll: true })
            box?.scrollIntoView({ block: 'nearest' })
          }}>{destinationName(target)} <span aria-hidden="true">↗</span></button>}
    </div>
  }
  const blocks: { group?: ViewGroup; items: Item[]; children: ReactNode[] }[] = []
  for (const { id, node, down, branches, exits } of rows(graph)) {
    if (!blocks.length || blocks.at(-1)?.group !== node.group) blocks.push({ group: node.group, items: [], children: [] })
    const block = blocks.at(-1)!
    if (isRow(node)) {
      const relations = branches.length > 0 && <div className="diagram-relations">
        {branches.map((link, i) => <div key={i}>{route(link, exits.has(link.to), true)}</div>)}
      </div>
      block.items.push({ node, id: prefix + '-' + id, relations })
      continue
    }
    block.children.push(<div key={id} className="diagram-row">
      <div className={branches.length ? 'diagram-fork' : undefined}>
        <Box node={node} id={prefix + '-' + id} />
        {branches.length > 0 && <div className="diagram-branches">
          {branches.map((link, i) => <div key={i}>{route(link, exits.has(link.to))}</div>)}
        </div>}
      </div>
      {down && <div className="diagram-next"><span data-change={down.change}>{linkText(down)}</span></div>}
    </div>)
  }
  return <div className="diagram-path">
    {blocks.map(({ group, items, children }, i) => {
      if (!group) return <div key={i}>{children}</div>
      if ('columns' in group) return <Grid key={i} width={width} group={group} items={items} />
      if (group.kind === 'tree') return <div className="diagram-outline" key={i}>
        {group.title && <div className="diagram-tree-title">{group.title}</div>}
        <TreeRows rows={outline(items)} />
      </div>
      return <fieldset className="diagram-group" key={i}><legend>{group.title}</legend>{children}</fieldset>
    })}
  </div>
}
