/** Restore incremental native task observations only within the same Harness binding. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { NativeTaskTracker, type NativeTaskObserver } from './native-tasks.ts'
import type { HarnessEvent } from './contracts.ts'
import type { TodoItem } from '@deepseek-ai/dsh-tool-todo'

const storedTasks = z.object({
  schema: z.literal('dsh.native-tasks.v1'), source: z.string(),
  tasks: z.array(z.object({ id: z.string(), item: z.object({ content: z.string().min(1), status: z.enum(['pending', 'in_progress', 'completed']) }) })),
})

/** Last observed tasks; the current native tool event remains the only trigger for a UI update. */
export class PersistedNativeTasks implements NativeTaskObserver {
  private source: string | undefined
  private tracker = new NativeTaskTracker()
  private saved = ''

  constructor(private readonly directory: string, private readonly harness: string,
    private readonly nativeId: () => string | undefined, private readonly report: (error: unknown) => void) {}

  /** @param event - Native fact. @returns The current binding's changed task snapshot, without tool execution. */
  accept(event: HarnessEvent): TodoItem[] | undefined {
    const nativeId = this.nativeId()
    const source = nativeId === undefined ? undefined : `${this.harness}:${nativeId}`
    const path = source === undefined ? undefined : join(this.directory, 'native-tasks', `${createHash('sha256').update(source).digest('hex')}.json`)
    if (source !== this.source) {
      this.source = source
      this.tracker = new NativeTaskTracker()
      this.saved = ''
      if (path !== undefined) {
        try {
          const stored = storedTasks.parse(JSON.parse(readFileSync(path, 'utf8')))
          if (stored.source !== source) throw new Error('Native task state belongs to a different binding')
          this.tracker = new NativeTaskTracker(stored.tasks)
          this.saved = JSON.stringify(stored.tasks)
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) this.report(error)
        }
      }
    }
    const todos = this.tracker.accept(event)
    if (path !== undefined) {
      const tasks = this.tracker.snapshot()
      const saved = JSON.stringify(tasks)
      if (saved !== this.saved) {
        const temporary = `${path}.${randomUUID()}.tmp`
        try {
          mkdirSync(join(this.directory, 'native-tasks'), { recursive: true, mode: 0o700 })
          writeFileSync(temporary, JSON.stringify({ schema: 'dsh.native-tasks.v1', source, tasks }), { flag: 'wx', mode: 0o600 })
          renameSync(temporary, path)
          this.saved = saved
        } catch (error) { this.report(error) }
        finally {
          try { rmSync(temporary, { force: true }) }
          catch (error) { this.report(error) }
        }
      }
    }
    return todos
  }
}
