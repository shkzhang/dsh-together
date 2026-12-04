import { describe, expect, it } from 'vitest'
import type { HarnessEvent } from '../src/contracts.ts'
import { NativeTaskTracker, nativeTodos } from '../src/native-tasks.ts'
import { DshTurnProjector } from '../src/projector.ts'
import { testSession } from './harness.ts'
import { PersistedNativeTasks } from '../src/native-task-state.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'vitest'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function start(id: string, name: string, args: unknown): HarnessEvent {
  return { type: 'tool-started', id, name, arguments: args }
}
function done(id: string, output = '', isError = false): HarnessEvent {
  return { type: 'tool-completed', id, output, isError }
}

describe('native task observation', () => {
  it('projects Antigravity update_steps with successful empty output and parallel work', () => {
    const tracker = new NativeTaskTracker()
    const steps = [{ title: 'saved baseline', status: 'done' }, { title: 'A', status: 'in_progress' }, { title: 'B', status: 'in_progress' }]
    tracker.accept(start('a', 'Run update_steps', { steps }))
    expect(tracker.accept(done('a'))).toEqual([
      { content: 'saved baseline', status: 'completed' }, { content: 'A', status: 'in_progress' }, { content: 'B', status: 'in_progress' },
    ])
    expect(tracker.accept(done('a'))).toBeUndefined()
    tracker.accept(start('b', 'Run update_steps', { steps }))
    expect(tracker.accept(done('b'))).toBeUndefined()
  })

  it('does not confuse background task queries or failed tools with todo snapshots', () => {
    const tracker = new NativeTaskTracker()
    tracker.accept(start('query', 'Run manage_task', { steps: [{ title: 'query', status: 'done' }] }))
    expect(tracker.accept(done('query'))).toBeUndefined()
    tracker.accept(start('fail', 'todo_write', { todos: [{ content: 'failed update', status: 'completed' }] }))
    expect(tracker.accept(done('fail', 'denied', true))).toBeUndefined()
    expect(nativeTodos([{ title: 'blocked work', status: 'blocked' }])).toBeUndefined()
    expect(nativeTodos([{ title: 'failed work', status: 'failed' }])).toBeUndefined()
  })

  it('observes Claude task creation, updates and deletion without executing a task', () => {
    const tracker = new NativeTaskTracker()
    tracker.accept(start('create', 'TaskCreate', { subject: 'original subject' }))
    expect(tracker.accept(done('create', '{"task":{"id":"1","subject":"saved subject"}}')))
      .toEqual([{ content: 'saved subject', status: 'pending' }])
    tracker.accept(start('fail-update', 'TaskUpdate', { taskId: '1', status: 'completed' }))
    expect(tracker.accept(done('fail-update', '{"success":false}'))).toBeUndefined()
    tracker.accept(start('update', 'TaskUpdate', { taskId: '1', status: 'in_progress' }))
    expect(tracker.accept(done('update', '{"success":true}'))).toEqual([{ content: 'saved subject', status: 'in_progress' }])
    tracker.accept(start('delete', 'TaskUpdate', { taskId: '1', status: 'deleted' }))
    expect(tracker.accept(done('delete', '{"success":true}'))).toEqual([])
  })

  it('requires a current TaskList before updating an unknown native ID', () => {
    const tracker = new NativeTaskTracker()
    tracker.accept(start('unknown', 'TaskUpdate', { taskId: 'old', status: 'completed' }))
    expect(tracker.accept(done('unknown', '{"success":true}'))).toBeUndefined()
    tracker.accept(start('list', 'TaskList', {}))
    expect(tracker.accept(done('list', '{"tasks":[{"id":"old","subject":"restored","status":"pending","blockedBy":[]}]}')))
      .toEqual([{ content: 'restored', status: 'pending' }])
    tracker.accept(start('update', 'TaskUpdate', { taskId: 'old', status: 'completed' }))
    expect(tracker.accept(done('update', '{"success":true}'))).toEqual([{ content: 'restored', status: 'completed' }])
  })

  it('writes only changed snapshots to the owning Session through the real projector', () => {
    const parent = testSession('/w', 'root')
    const member = testSession('/w', 'member')
    member.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(member, 1, 1, 'codex', 'native', { toolOnlyFinish: true })
    projector.begin([])
    const event: HarnessEvent = { type: 'tasks', todos: [{ content: 'own task', status: 'pending' }] }
    projector.accept(event)
    projector.accept(event)
    expect(member.snapshotEvents().filter(row => row.type === 'todo/write').map(row => row.data)).toEqual([{ todos: event.todos }])
    expect(parent.snapshotEvents().filter(row => row.type === 'todo/write')).toEqual([])
    expect(new NativeTaskTracker().accept(done('old'))).toBeUndefined()
  })

  it('restores incremental task IDs only for the same native binding in the same Session directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'together-tasks-'))
    roots.push(root)
    const errors: unknown[] = []
    let nativeId = 'thread-one'
    const first = new PersistedNativeTasks(root, 'claude', () => nativeId, error => errors.push(error))
    first.accept(start('create', 'TaskCreate', { subject: 'same native task' }))
    first.accept(done('create', '{"task":{"id":"1","subject":"same native task"}}'))
    const resumed = new PersistedNativeTasks(root, 'claude', () => nativeId, error => errors.push(error))
    resumed.accept(start('update', 'TaskUpdate', { taskId: '1', status: 'in_progress' }))
    expect(resumed.accept(done('update', '{"success":true}'))).toEqual([{ content: 'same native task', status: 'in_progress' }])
    nativeId = 'thread-two'
    resumed.accept(start('foreign', 'TaskUpdate', { taskId: '1', status: 'completed' }))
    expect(resumed.accept(done('foreign', '{"success":true}'))).toBeUndefined()
    const member = new PersistedNativeTasks(join(root, 'member'), 'claude', () => 'thread-one', error => errors.push(error))
    member.accept(start('foreign', 'TaskUpdate', { taskId: '1', status: 'completed' }))
    expect(member.accept(done('foreign', '{"success":true}'))).toBeUndefined()
    expect(errors).toEqual([])
  })

  it('persists replacement IDs even when the visible list is unchanged', () => {
    const root = mkdtempSync(join(tmpdir(), 'together-task-ids-'))
    roots.push(root)
    const report = (error: unknown) => { throw error }
    const tracker = new PersistedNativeTasks(root, 'claude', () => 'native', report)
    for (const id of ['old', 'new']) {
      tracker.accept(start(id, 'TaskList', {}))
      tracker.accept(done(id, JSON.stringify({ tasks: [{ id, subject: 'Same title', status: 'pending' }] })))
    }
    const reopened = new PersistedNativeTasks(root, 'claude', () => 'native', report)
    reopened.accept(start('update', 'TaskUpdate', { taskId: 'new', status: 'completed' }))
    expect(reopened.accept(done('update', '{"success":true}'))).toEqual([{ content: 'Same title', status: 'completed' }])
  })
})
