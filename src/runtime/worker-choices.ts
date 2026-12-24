import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { execution, type Choices, type WorkerExecution } from '../shared/worker-execution'
import { writeJson } from './json-file'

// The desktop process is the sole writer. The terminal server reads the same
// atomic snapshot at launch. A selection never edits a reviewed plan revision.
export class WorkerChoices {
  constructor(private readonly directory: string) {}

  private file(taskId: string) {
    if (typeof taskId !== 'string' || !taskId) throw new Error('Expected a parent Task ID')
    return join(this.directory, 'worker-choices', encodeURIComponent(taskId) + '.json')
  }

  read(taskId: string): Choices {
    let raw
    try { raw = JSON.parse(readFileSync(this.file(taskId), 'utf8')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw error
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid saved worker choices')
    return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, execution(value)]))
  }

  remove(taskId: string) {
    rmSync(this.file(taskId), { force: true })
  }

  set(taskId: string, key: string, value: WorkerExecution | null) {
    if (typeof key !== 'string' || !/^(phase|task)\/.+/.test(key)) throw new Error('Invalid worker key')
    const choices = this.read(taskId)
    if (value === null) delete choices[key]
    else choices[key] = execution(value)
    writeJson(this.file(taskId), choices)
    return choices
  }
}
