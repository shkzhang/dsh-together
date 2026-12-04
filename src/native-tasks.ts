/** Read-only projection of native plans and successful task-tool results into DSH todos. */
import type { TodoItem } from '@deepseek-ai/dsh-tool-todo'
import type { HarnessEvent } from './contracts.ts'

/** One observed task with the native ID required for later incremental updates. */
export interface NativeTaskRecord { readonly id: string; readonly item: TodoItem }

/** Consumer shared by in-memory child projections and binding-scoped durable projections. */
export interface NativeTaskObserver {
  /** @param event - Native execution fact. @returns A changed whole-list snapshot, if any. */
  accept(event: HarnessEvent): TodoItem[] | undefined
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function decoded(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return object(value)
  try { return object(JSON.parse(value)) }
  catch (error) { return undefined /* Native prose is not a structured task update. */ }
}

/**
 * Read the full-list formats of ACP plans, Codex plans and native todo tools.
 * @param value - Wire list, not free-form assistant prose.
 * @returns Portable snapshot, or undefined for an unsupported/malformed list. Empty clears the list.
 */
export function nativeTodos(value: unknown): TodoItem[] | undefined {
  if (!Array.isArray(value)) return undefined
  const todos: TodoItem[] = []
  for (const raw of value) {
    const item = object(raw)
    const content = item?.content ?? item?.title ?? item?.step ?? item?.subject
    const state = item?.status
    const status = state === 'done' ? 'completed' : state
    if (typeof content !== 'string' || content.trim() === ''
      || (status !== 'pending' && status !== 'in_progress' && status !== 'completed')) return undefined
    todos.push({ content: content.trim(), status })
  }
  return todos
}

/** A fresh tracker per native turn; no task list is carried across Harness bindings. */
export class NativeTaskTracker {
  private readonly calls = new Map<string, { name: string; args: Record<string, unknown> }>()
  private readonly settled = new Set<string>()
  private readonly tasks = new Map<string, TodoItem>()
  private last: string | undefined

  constructor(initial: readonly NativeTaskRecord[] = []) {
    for (const task of initial) this.tasks.set(task.id, task.item)
  }

  /** @returns Known native IDs and their latest observed states, for same-binding restoration. */
  snapshot(): NativeTaskRecord[] { return [...this.tasks].map(([id, item]) => ({ id, item })) }

  /**
   * Observe structured plans and task tools without executing any DSH tool.
   * @param event - Next native fact; failed/repeated tools cannot update state.
   * @returns Only a changed whole-list snapshot. Unknown incremental IDs require a TaskList first.
   */
  accept(event: HarnessEvent): TodoItem[] | undefined {
    if (event.type === 'tasks') return this.changed(event.todos)
    if (event.type === 'assistant') {
      for (const block of event.content) if (block.type === 'tool-call') this.start(block.id.replace(/^(?:claude|codex):/u, ''), block.name, block.arguments)
    }
    if (event.type === 'tool-started') this.start(event.id, event.name, event.arguments)
    if (event.type !== 'tool-completed' || this.settled.has(event.id)) return undefined
    this.settled.add(event.id)
    const call = this.calls.get(event.id)
    this.calls.delete(event.id)
    if (call === undefined || event.isError) return undefined
    const { name, args } = call
    const result = decoded(event.output)
    if (result?.success === false) return undefined
    if (name === 'TodoWrite' || name === 'todo_write') return this.changed(nativeTodos(args.todos))
    if (name === 'update_steps' || name === 'Run update_steps') return this.changed(nativeTodos(args.steps))
    if (name === 'TaskList') {
      if (!Array.isArray(result?.tasks)) return undefined
      const items = nativeTodos(result.tasks)
      if (items === undefined) return undefined
      const ids = result.tasks.map(raw => object(raw)?.id)
      if (ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) return undefined
      this.tasks.clear()
      items.forEach((item, index) => this.tasks.set(String(ids[index]), item))
    } else if (name === 'TaskCreate') {
      const task = object(result?.task)
      if (typeof task?.id !== 'string' || typeof task.subject !== 'string' || task.subject.trim() === '') return undefined
      this.tasks.set(task.id, { content: task.subject, status: 'pending' })
    } else if (name === 'TaskUpdate') {
      if (result?.success !== true || typeof args.taskId !== 'string') return undefined
      const previous = this.tasks.get(args.taskId)
      if (previous === undefined) return undefined
      if (args.status === 'deleted') this.tasks.delete(args.taskId)
      else {
        const status = object(result.statusChange)?.to ?? args.status ?? previous.status
        const next = nativeTodos([{ content: args.subject ?? previous.content, status }])?.[0]
        if (next === undefined) return undefined
        this.tasks.set(args.taskId, next)
      }
    } else return undefined
    return this.changed([...this.tasks.values()])
  }

  private start(id: string, name: string, value: unknown): void {
    const args = decoded(value)
    if (args !== undefined && !this.settled.has(id)) this.calls.set(id, { name, args })
  }

  private changed(todos: TodoItem[] | undefined): TodoItem[] | undefined {
    if (todos === undefined) return undefined
    const key = JSON.stringify(todos)
    if (key === this.last) return undefined
    this.last = key
    return todos
  }
}
