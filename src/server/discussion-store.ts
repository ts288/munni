import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { writeJson } from '../runtime/json-file'
import { branchRoles, isWorkRequest, type Branch, type Discussion, type DiscussionEdit } from '../shared/discussion'

function id(value: string) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(value)) throw new Error('Invalid discussion ID')
  return value
}

function line(value: string, max = 400) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value))
    throw new Error('Use a short, nonempty line for each discussion item')
  return value.trim()
}

function items(values: string[]) {
  if (!Array.isArray(values) || !values.length || values.length > 12) throw new Error('Expected 1–12 discussion items')
  return values.map(value => line(line(value).replace(/^(-\s+)+/, '')))
}

function branch(node: Branch): Branch {
  if (!node || !Array.isArray(node.details) || node.details.length > 12) throw new Error('Expected detail sections')
  if (node.role !== undefined && !branchRoles.includes(node.role)) throw new Error('Invalid discussion role')
  if (node.relatedIds !== undefined && (!Array.isArray(node.relatedIds) ||
    node.relatedIds.length > 32 || new Set(node.relatedIds).size !== node.relatedIds.length))
    throw new Error('Expected distinct related branch IDs')
  return { id: id(node.id), parentId: node.parentId === null ? null : id(node.parentId),
    kind: line(node.kind, 40), title: line(node.title, 160), summary: items(node.summary),
    ...(node.role && { role: node.role }),
    ...(node.question !== undefined && { question: line(node.question, 200) }),
    ...(node.caption !== undefined && { caption: line(node.caption, 80) }),
    ...(node.mapSummary !== undefined && { mapSummary: line(node.mapSummary, 120) }),
    ...(node.relatedIds && { relatedIds: node.relatedIds.map(id) }),
    details: node.details.map(section => ({ title: line(section.title, 100), items: items(section.items) })) }
}

function validate(tree: Discussion) {
  if (!Number.isSafeInteger(tree.revision) || tree.revision < 1 || !Array.isArray(tree.history) ||
      !Array.isArray(tree.nodes) || tree.nodes[0]?.parentId !== null) throw new Error('Invalid discussion root')
  const known = new Set<string>()
  const requests = new Set<string>()
  for (const node of tree.nodes) {
    branch(node)
    // Parents are created first. A pending edit cannot introduce a cycle or a second root.
    if (known.has(node.id) || (known.size && !known.has(node.parentId!))) throw new Error('Invalid discussion parent')
    if (node.parentId && requests.has(node.parentId)) throw new Error('A request cannot be a discussion parent')
    if (isWorkRequest(node)) {
      if (node.parentId !== tree.nodes[0].id || node.role) throw new Error('Keep work requests directly under the goal without a role')
      requests.add(node.id)
    }
    known.add(node.id)
  }
  if (!known.has(tree.currentId) || requests.has(tree.currentId)) throw new Error('Unknown current branch')
  for (const node of tree.nodes) {
    if (node.relatedIds?.some(other => other === node.id || !known.has(other) || requests.has(other) ||
      (requests.has(node.id) && other === tree.nodes[0].id))) throw new Error('Invalid related branch')
  }
  for (const edit of tree.history) {
    branch(edit.previous)
    line(edit.reason)
    if (!known.has(edit.previous.id) || !Number.isFinite(edit.at) || !Number.isSafeInteger(edit.revision))
      throw new Error('Invalid discussion history')
  }
  return tree
}

// Task IDs are globally unique. Keep the first worktree directory even after
// implementation moves to a temporary checkout or that checkout disappears.
export class DiscussionStore {
  private locations = new Map<string, string>()
  private indexError?: Error
  constructor(private root: string) {
    try {
      for (const dir of readdirSync(root, { withFileTypes: true })) {
        if (!dir.isDirectory() || !/^[a-f0-9]{64}$/.test(dir.name)) continue
        for (const task of readdirSync(join(root, dir.name), { withFileTypes: true })) {
          if (!task.isDirectory()) continue
          // mkdir and a temporary file can survive a failed first atomic write.
          // Only a published file reserves a location, even if it is corrupt.
          const file = join(root, dir.name, task.name, 'discussion.json')
          if (!lstatSync(file, { throwIfNoEntry: false })) continue
          this.locations.set(task.name, this.locations.has(task.name) ? '' : dir.name)
        }
      }
    } catch (error) {
      // Keep terminals and legacy Tasks available, but do not fork a tree on an incomplete index.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.indexError = error as Error
    }
  }

  private file(worktreeId: string, taskId: string) {
    return join(this.root, worktreeId, id(taskId), 'discussion.json')
  }

  has(taskId: string) {
    if (this.indexError) throw this.indexError
    return this.locations.has(taskId)
  }

  show(taskId: string): Discussion | undefined {
    if (this.indexError) throw this.indexError
    const worktreeId = this.locations.get(taskId)
    if (worktreeId === undefined) return
    if (!worktreeId) throw new Error('Multiple discussion locations for this Task')
    const tree: Discussion = JSON.parse(readFileSync(this.file(worktreeId, taskId), 'utf8'))
    if (tree.taskId !== taskId || tree.worktreeId !== worktreeId) throw new Error('Mismatched discussion location')
    return validate(tree)
  }

  // Called only after a permanent Task deletion. Never remove a directory
  // recursively or discard a file that belongs to another Task.
  remove(taskId: string) {
    const tree = this.show(taskId)
    if (!tree) return
    unlinkSync(this.file(tree.worktreeId, taskId))
    this.locations.delete(taskId)
  }

  update(taskId: string, directory: string, revision: number, edit: DiscussionEdit): Discussion {
    const before = this.show(taskId)
    if (revision !== (before?.revision ?? 0)) throw new Error('Discussion changed. Read the latest context before editing.')
    const worktreeId = before?.worktreeId ?? createHash('sha256').update(directory).digest('hex')
    const nodes = before?.nodes.slice() ?? []
    const history = before?.history.slice() ?? []
    if (!edit || (!edit.node && edit.currentId === undefined)) throw new Error('Provide a node or currentId')
    if (edit.node) {
      const node = branch(edit.node)
      const index = nodes.findIndex(other => other.id === node.id)
      if (index === -1) nodes.push(node)
      else {
        const previous = nodes[index]
        if (node.parentId !== previous.parentId) throw new Error('Keep the original parent of an existing branch')
        if (isWorkRequest(node) !== isWorkRequest(previous)) throw new Error('Keep work requests separate from discussion branches')
        if (JSON.stringify(previous) !== JSON.stringify(node)) {
          history.push({ at: Date.now(), revision: revision + 1, previous, reason: line(edit.reason!) })
          nodes[index] = node
        }
      }
    }
    const currentId = edit.currentId === undefined
      ? isWorkRequest(edit.node!) && before ? before.currentId : edit.node!.id
      : id(edit.currentId)
    const tree = validate({ taskId, worktreeId, revision: revision + 1, currentId, nodes, history })
    if (JSON.stringify(tree).length > 1024 * 1024) throw new Error('Discussion exceeds the storage limit')
    writeJson(this.file(worktreeId, taskId), tree)
    this.locations.set(taskId, worktreeId)
    return tree
  }
}
