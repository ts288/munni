import type { GitCommit } from './git'

interface Lane { hash: string; color: number }
interface Edge { from: number; to: number; color: number }

// Topological order guarantees that every parent appears below its children.
// Keep one open lane per outstanding parent, reusing the first parent's color.
export function gitGraph(commits: GitCommit[]) {
  let lanes: Lane[] = []
  let color = 0
  let columns = 1
  const rows = commits.map(commit => {
    const incoming = lanes.findIndex(l => l.hash === commit.hash)
    const column = incoming < 0 ? lanes.length : incoming
    const point = lanes[column] ?? { hash: commit.hash, color: color++ }
    const next = lanes.filter(l => l !== point)
    const edges: Edge[] = []
    let insert = column
    for (const [index, hash] of commit.parents.entries()) {
      if (next.some(l => l.hash === hash)) continue
      next.splice(insert++, 0, { hash, color: index === 0 ? point.color : color++ })
    }
    const positions = new Map(next.map((lane, i) => [lane.hash, i]))
    lanes.forEach((lane, from) => {
      if (lane !== point) edges.push({ from, to: positions.get(lane.hash)!, color: lane.color })
    })
    for (const parent of commit.parents) {
      const to = positions.get(parent)!
      edges.push({ from: column, to, color: next[to].color })
    }
    columns = Math.max(columns, column + 1, next.length)
    const row = { commit, point, column, lanes, edges }
    lanes = next
    return row
  })
  return { rows, columns }
}
