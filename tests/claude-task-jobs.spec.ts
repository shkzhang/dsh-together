import { describe, expect, it, vi } from 'vitest'
import { JobId } from '@deepseek-ai/dsh-jobs'
import type { JobHandle, JobHooks, JobSpec } from '@deepseek-ai/dsh-jobs'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { HarnessNativeNoticeEvent } from '../src/contracts.ts'
import { Context } from '@deepseek-ai/cordis'
import { ClaudeTaskJobs, type ClaudeTaskJobRegistry } from '../src/providers/claude-task-jobs.ts'
import { connectionJobs } from '../src/providers/claude.ts'

/** Notice carrying one CLI task frame, as the mapper publishes it. */
function notice(body: Record<string, unknown>): HarnessNativeNoticeEvent {
  const frame = JSON.stringify(body)
  return {
    type: 'native-notice',
    id: String(body.uuid),
    summary: String(body.subtype),
    text: frame,
    modelInput: false,
  }
}

/** Registry double that runs the producer immediately, like the real one. */
function registry(): {
  readonly started: JobSpec[]
  readonly hooks: JobHooks[]
  readonly service: ClaudeTaskJobRegistry
} {
  const started: JobSpec[] = []
  const hooks: JobHooks[] = []
  const service: ClaudeTaskJobRegistry = {
    start: (spec) => {
      started.push(spec)
      const handle: JobHandle = {
        id: JobId(`claude-${String(started.length)}`),
        append: () => {},
        updateProgress: () => {},
      }
      hooks.push(spec.run(handle))
      return handle.id
    },
  }
  return { started, hooks, service }
}

function subject(jobs: ClaudeTaskJobRegistry | undefined): {
  readonly tasks: ClaudeTaskJobs
  readonly stopNativeTask: (taskId: string) => void
} {
  const stopNativeTask = vi.fn()
  const warn = vi.fn()
  return {
    tasks: new ClaudeTaskJobs(jobs, SessionId('federated-jobs'), stopNativeTask, warn),
    stopNativeTask,
  }
}

describe('ClaudeTaskJobs', () => {
  it('lists a native task as a Claude job and settles it with the reported status', async () => {
    const jobs = registry()
    const { tasks } = subject(jobs.service)

    tasks.notice(notice({ subtype: 'task_started', task_id: 'b1', description: '后台等待续训报错', uuid: 'n1' }))
    expect(jobs.started[0]).toMatchObject({
      kind: 'claude',
      label: '后台等待续训报错',
      owner: SessionId('federated-jobs'),
    })

    tasks.notice(notice({ subtype: 'task_notification', task_id: 'b1', status: 'failed', summary: '任务失败', uuid: 'n2' }))
    await expect(jobs.hooks[0]?.done).resolves.toEqual({ status: 'failed', detail: '任务失败' })
    // The same task's later frames never register a second job.
    tasks.notice(notice({ subtype: 'task_started', task_id: 'b1', description: 'dup', uuid: 'n3' }))
    expect(jobs.started).toHaveLength(1)
  })

  it('settles an unfinished mirror when the notification never arrives', async () => {
    const jobs = registry()
    const { tasks } = subject(jobs.service)
    tasks.notice(notice({ subtype: 'task_started', task_id: 'b2', description: '监控训练', uuid: 'n4' }))
    tasks.notice(notice({ subtype: 'task_updated', task_id: 'b2', patch: { status: 'failed' }, uuid: 'n5' }))
    await expect(jobs.hooks[0]?.done).resolves.toEqual({ status: 'failed' })
  })

  it('stops the native task when the human kills the job, and closes remaining ones with the connection', async () => {
    const jobs = registry()
    const { tasks, stopNativeTask } = subject(jobs.service)
    tasks.notice(notice({ subtype: 'task_started', task_id: 'b3', description: '下载报告', uuid: 'n6' }))
    jobs.hooks[0]?.cancel('stopped from DSH')
    expect(stopNativeTask).toHaveBeenCalledWith('b3')

    tasks.notice(notice({ subtype: 'task_started', task_id: 'b4', description: '上传脚本', uuid: 'n7' }))
    tasks.stopAll('connection closed')
    await expect(jobs.hooks[1]?.done).resolves.toEqual({ status: 'killed', detail: 'connection closed' })
  })

  it('keeps running without a job service', () => {
    const { tasks } = subject(undefined)
    expect(() => {
      tasks.notice(notice({ subtype: 'task_started', task_id: 'b5', description: '无注册表', uuid: 'n8' }))
    }).not.toThrow()
  })
})

describe('connectionJobs', () => {
  it('answers undefined for a composition without the job service instead of throwing', () => {
    // Reading the proxy property ctx.jobs throws 'without inject' for an
    // injection this context never declared, which used to fail the whole turn.
    expect(connectionJobs(new Context())).toBeUndefined()
  })

  it('returns the registry the context provides', () => {
    const service = registry().service
    const ctx = { get: (name: string) => name === 'jobs' ? service : undefined }
    expect(connectionJobs(ctx)).toBe(service)
  })
})
