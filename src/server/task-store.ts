import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { writeJson } from '../runtime/json-file'
import { taskStatuses, type Task, type TaskCreate, type TaskPatch, type TaskView } from '../shared/types'

function directory(path: string) {
  if (typeof path !== 'string' || !isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Working directory does not exist: ${path}`)
  }
  return realpathSync(path)
}

function title(value: string) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Task title is required')
  return value.trim()
}

export class TaskStore {
  private tasks = new Map<string, Task>()
  private loadError?: Error

  constructor(private readonly file: string) {
    try {
      const saved: unknown = JSON.parse(readFileSync(file, 'utf8'))
      this.tasks = this.restore(saved)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.loadError = new Error(`Cannot load Tasks from ${file}: ${(error as Error).message}`)
        console.error(this.loadError.message)
      }
    }
  }

  private restore(saved: unknown) {
    if (!Array.isArray(saved)) throw new Error('Expected an array of Tasks')
    const tasks = new Map<string, Task>()
    for (const task of saved) {
      if (!task || typeof task.id !== 'string' || !task.id ||
          typeof task.projectId !== 'string' || !isAbsolute(task.projectId) ||
          (task.parentTaskId !== null && typeof task.parentTaskId !== 'string') ||
          typeof task.title !== 'string' || !task.title.trim() ||
          typeof task.description !== 'string' || !taskStatuses.includes(task.status) ||
          (task.workingDirectory !== null &&
            (typeof task.workingDirectory !== 'string' || !isAbsolute(task.workingDirectory))) ||
          !Number.isFinite(task.createdAt) || !Number.isFinite(task.updatedAt)) {
        throw new Error(`Invalid Task record: ${task?.id ?? '(missing ID)'}`)
      }
      // Older stores have no revision. Persist the initial value on the next mutation.
      if (task.revision === undefined) task.revision = 1
      if (task.status !== 'completed' || !Number.isFinite(task.completedAt)) delete task.completedAt
      if (!Number.isSafeInteger(task.revision) || task.revision < 1) throw new Error('Invalid Task revision')
      if (tasks.has(task.id)) throw new Error(`Duplicate Task ID: ${task.id}`)
      tasks.set(task.id, task)
    }
    const checked = new Set<string>()
    for (const task of tasks.values()) {
      const chain = new Set<string>()
      let item = task
      while (!checked.has(item.id)) {
        if (chain.has(item.id)) throw new Error(`Task parent cycle at ${item.id}`)
        chain.add(item.id)
        if (item.parentTaskId === null) break
        const parent = tasks.get(item.parentTaskId)
        if (!parent) throw new Error(`Task ${item.id} has missing parent ${item.parentTaskId}`)
        if (parent.projectId !== item.projectId) throw new Error(`Task ${item.id} has a parent in another project`)
        item = parent
      }
      for (const id of chain) checked.add(id)
    }
    return tasks
  }

  private assertLoaded() {
    if (this.loadError) throw this.loadError
  }

  has(id: string) {
    this.assertLoaded()
    return this.tasks.has(id)
  }

  get(id: string) {
    this.assertLoaded()
    const task = this.tasks.get(id)
    if (!task) throw new Error(`Task does not exist: ${id}`)
    return task
  }

  private view(task: Task): TaskView {
    let ancestor = task
    while (!ancestor.workingDirectory && ancestor.parentTaskId) ancestor = this.get(ancestor.parentTaskId)
    return { ...task, effectiveWorkingDirectory: ancestor.workingDirectory ?? task.projectId }
  }

  show(id: string) {
    return this.view(this.get(id))
  }

  list(projectId?: string) {
    this.assertLoaded()
    return [...this.tasks.values()]
      .filter(task => projectId === undefined || task.projectId === projectId)
      .map(task => this.view(task))
  }

  private commit(next: Map<string, Task>) {
    writeJson(this.file, [...next.values()])
    this.tasks = next
  }

  // Publish a batch of newly assigned Tasks together. No individual worker is
  // visible before validation or left behind if the plan write fails.
  withChildren<T>(parentTaskId: string, children: Pick<Task, 'id' | 'title' | 'description'>[], save: () => T) {
    const parent = this.get(parentTaskId)
    const previous = this.tasks
    const next = new Map(previous)
    const now = Date.now()
    for (const child of children) {
      if (next.has(child.id)) throw new Error('Duplicate child Task')
      next.set(child.id, { ...child, title: title(child.title), parentTaskId, projectId: parent.projectId,
        revision: 1, workingDirectory: null, status: 'pending', createdAt: now, updatedAt: now })
    }
    this.commit(next)
    try { return save() }
    catch (error) { this.commit(previous); throw error }
  }

  private inferProject(from?: string) {
    if (!from) throw new Error('Specify a project directory with --project')
    const cwd = directory(from)
    const projects = new Set([...this.tasks.values()].map(task => task.projectId))
    // A worktree outside the project can identify its project via a task directory.
    const matches = new Map<string, number>()
    for (const task of this.tasks.values()) {
      for (const path of [task.projectId, task.workingDirectory]) {
        if (!path) continue
        const suffix = relative(path, cwd)
        if (suffix === '..' || suffix.startsWith('..' + sep) || isAbsolute(suffix)) continue
        matches.set(task.projectId, Math.max(matches.get(task.projectId) ?? 0, path.length))
      }
    }
    const ranked = [...matches].sort((a, b) => b[1] - a[1])
    if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) {
      throw new Error('More than one project matches this directory. Specify --project.')
    }
    if (ranked.length) return ranked[0][0]
    if (projects.size) throw new Error('No project matches this directory. Specify --project.')
    return cwd
  }

  create(input: TaskCreate) {
    this.assertLoaded()
    const parent = input.parentTaskId ? this.get(input.parentTaskId) : undefined
    const projectId = input.projectId !== undefined ? directory(input.projectId)
      : parent?.projectId ?? this.inferProject(input.from)
    const now = Date.now()
    const task: Task = {
      id: randomUUID(), revision: 0, projectId, parentTaskId: null, title: title(input.title), description: '',
      status: 'pending', workingDirectory: null, createdAt: now, updatedAt: now,
    }
    return this.save(task, input)
  }

  update(id: string, patch: TaskPatch, revision?: number) {
    const current = this.get(id)
    if ((patch.status !== undefined || revision !== undefined) && revision !== current.revision) {
      throw new Error(`Expected Task revision ${current.revision}. Run munni task show ${id} --json and review the changes.`)
    }
    return this.save(current, patch)
  }

  private save(previous: Task, patch: TaskPatch) {
    const task = { ...previous, revision: previous.revision + 1, updatedAt: Date.now() }
    if (patch.title !== undefined) task.title = title(patch.title)
    if (patch.description !== undefined) {
      if (typeof patch.description !== 'string') throw new Error('Task description must be text')
      task.description = patch.description
    }
    if (patch.status !== undefined) {
      if (!taskStatuses.includes(patch.status)) throw new Error('Invalid Task status')
      task.status = patch.status
    }
    // Editing an already completed task must not move it down the chat log.
    // Older task files only have the last update time.
    if (task.status === 'completed') {
      task.completedAt = previous.status === 'completed' ? previous.completedAt ?? previous.updatedAt : task.updatedAt
    } else delete task.completedAt
    if (patch.workingDirectory !== undefined) {
      task.workingDirectory = patch.workingDirectory === null ? null : directory(patch.workingDirectory)
    }
    if (patch.parentTaskId !== undefined) {
      task.parentTaskId = patch.parentTaskId
      let parentId = task.parentTaskId
      while (parentId !== null) {
        if (parentId === task.id) throw new Error('Task parent would create a cycle')
        const parent = this.get(parentId)
        if (parent.projectId !== task.projectId) throw new Error('Task and parent must belong to the same project')
        parentId = parent.parentTaskId
      }
    }
    this.commit(new Map(this.tasks).set(task.id, task))
    return this.view(task)
  }

  delete(id: string) {
    this.get(id)
    if ([...this.tasks.values()].some(task => task.parentTaskId === id)) {
      throw new Error('Remove or move child Tasks before deleting this Task')
    }
    const next = new Map(this.tasks)
    next.delete(id)
    this.commit(next)
  }
}
