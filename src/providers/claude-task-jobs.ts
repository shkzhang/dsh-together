/**
 * Mirror Claude Code's own background tasks into DSH's job roster, so a task
 * the CLI keeps running appears in the same per-session job list as DSH's jobs
 * — with its label, live status, terminal reason, and the human kill.
 * @module dsh-federated-harness/providers/claude-task-jobs
 */

import type { JobHandle, JobId, JobKind, JobOutcome, JobSpec } from '@deepseek-ai/dsh-jobs'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ClaudeTaskFrame } from './claude-task-events.ts'

declare module '@deepseek-ai/dsh-jobs/view' {
  interface JobKindMap {
    /** One background task Claude Code runs on its own side of the connection. */
    claude: 'claude'
  }
}

/** Kind prefix of a mirrored native task (`claude-1`, `claude-2`, …). */
const CLAUDE_TASK_KIND: JobKind = 'claude'

/** Default label when the native task names no description. */
const FALLBACK_LABEL = 'Claude Code background task'

/** The slice of the host job registry this mirror needs. */
export interface ClaudeTaskJobRegistry {
  start(spec: JobSpec): JobId
}

/**
 * Map one native terminal status onto DSH's job outcome.
 * @param status - `status` the CLI reported for the task.
 * @param detail - summary or patch text carried beside that status.
 * @returns the outcome the job record settles with.
 */
function outcomeFor(status: string | undefined, detail?: string): JobOutcome {
  const extra = detail === undefined || detail === '' ? {} : { detail }
  if (status === 'completed') return { status: 'completed', ...extra }
  if (status === 'failed') return { status: 'failed', ...extra }
  if (status === 'stopped' || status === 'killed' || status === 'cancelled') {
    return { status: 'killed', ...extra }
  }
  return { status: 'failed', detail: detail === undefined || detail === '' ? `task ended: ${String(status)}` : detail }
}

/** One mirrored task: its registry id and the resolver its `done` promise waits on. */
interface MirroredTask {
  readonly job: JobHandle
  line?: string
  terminalPatch?: JobOutcome
  settle(outcome: JobOutcome): void
}

/**
 * Job records for the native tasks of one Claude connection. Registration is
 * best-effort: a composition without a job controller lists nothing.
 */
export class ClaudeTaskJobs {
  private readonly live = new Map<string, MirroredTask>()
  /** Runs already listed and settled, so a repeated frame cannot list twice. */
  private readonly done = new Set<string>()
  private unavailable = false

  constructor(
    private readonly jobs: ClaudeTaskJobRegistry | undefined,
    private readonly owner: SessionId,
    private readonly stopNativeTask: (taskId: string) => void,
    private readonly warn: (message: string) => void,
  ) {}

  /**
   * Apply one native lifecycle frame to its matching task run.
   * @param frame - task state reported by the SDK.
   */
  frame(frame: ClaudeTaskFrame): void {
    const key = JSON.stringify([frame.task_id, frame.run_id ?? null])
    if (frame.subtype === 'task_started') {
      this.start(key, frame.task_id, frame.description || FALLBACK_LABEL)
      return
    }
    const task = this.live.get(key)
    if (task === undefined) return
    switch (frame.subtype) {
      case 'task_progress': {
        if (task.terminalPatch !== undefined) return
        const text = frame.summary?.trim() || frame.last_tool_name || frame.description
        const line = text.replace(/\s+/gu, ' ').trim().slice(0, 500)
        if (line !== '' && line !== task.line) {
          task.line = line
          task.job.updateProgress(line)
        }
        return
      }
      case 'task_updated': {
        const { status, error } = frame.patch
        if (status === 'failed' || status === 'completed' || status === 'killed') {
          // Prefer the terminal notification's summary when both frames arrive.
          task.terminalPatch = outcomeFor(status, error)
        }
        return
      }
      case 'task_notification':
        this.settle(key, outcomeFor(frame.status, frame.summary || task.terminalPatch?.detail))
    }
  }

  /** Settle every remaining mirror when the native connection ends. */
  stopAll(detail: string): void {
    for (const [key, task] of this.live) this.settle(key, task.terminalPatch ?? { status: 'killed', detail })
  }

  private start(key: string, taskId: string, label: string): void {
    if (this.live.has(key) || this.done.has(key) || this.jobs === undefined || this.unavailable) return
    const settled = Promise.withResolvers<JobOutcome>()
    try {
      this.jobs.start({
        kind: CLAUDE_TASK_KIND,
        label,
        owner: this.owner,
        run: (job: JobHandle) => {
          this.live.set(key, { job, settle: outcome => { settled.resolve(outcome) } })
          return {
            cancel: () => { this.stopNativeTask(taskId) },
            done: settled.promise,
          }
        },
      })
    } catch (error: unknown) {
      this.unavailable = true
      this.warn(`federated-harness: native background tasks are not listed as DSH jobs: ${
        error instanceof Error ? error.message : String(error)}`)
    }
  }

  private settle(key: string, outcome: JobOutcome): void {
    const task = this.live.get(key)
    if (task === undefined) return
    this.live.delete(key)
    // Bounded memory: this connection lists a few dozen tasks at most, and a
    // cleared set only lets an ancient repeat register again.
    if (this.done.size >= 512) this.done.clear()
    this.done.add(key)
    task.settle(outcome)
  }
}
