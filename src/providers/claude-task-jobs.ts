/**
 * Mirror Claude Code's own background tasks into DSH's job roster, so a task
 * the CLI keeps running appears in the same per-session job list as DSH's jobs
 * — with its label, live status, terminal reason, and the human kill.
 * @module dsh-federated-harness/providers/claude-task-jobs
 */

import type { JobHandle, JobId, JobKind, JobOutcome, JobSpec } from '@deepseek-ai/dsh-jobs'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { HarnessNativeNoticeEvent } from '../contracts.ts'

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
  readonly jobId: JobId
  settle(outcome: JobOutcome): void
}

/**
 * Job records for the native tasks of one Claude connection. Registration is
 * best-effort: a composition without a job controller keeps the transcript
 * notices and simply lists nothing.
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
   * Apply one native task notice to the roster.
   * @param event - notice whose text is the CLI's own task frame.
   */
  notice(event: HarnessNativeNoticeEvent): void {
    const message = parseFrame(event.text)
    if (message === undefined) return
    const taskId = message.task_id
    if (typeof taskId !== 'string') return
    // A resumed native task keeps its id and earns a new run id, so the run is
    // the registerable unit: a repeated frame of one run cannot list twice.
    const runId = typeof message.run_id === 'string' ? message.run_id : ''
    const key = `${taskId}@${runId}`
    const subtype = message.subtype
    if (subtype === 'task_started') {
      const description = typeof message.description === 'string' ? message.description : undefined
      this.start(key, taskId, description === undefined || description === '' ? FALLBACK_LABEL : description)
      return
    }
    if (subtype === 'task_notification') {
      this.settle(key, outcomeFor(
        typeof message.status === 'string' ? message.status : undefined,
        typeof message.summary === 'string' ? message.summary : undefined,
      ))
      return
    }
    if (subtype === 'task_updated') {
      // The level frame carries no summary; only a terminal patch settles here,
      // and the notification that follows still reports the task's own reason.
      const patch = message.patch
      const status = typeof patch === 'object' && patch !== null
        ? (patch as { status?: unknown }).status
        : undefined
      if (status === 'failed' || status === 'completed') {
        this.settle(key, outcomeFor(status))
      }
    }
  }

  /** Settle every still-running mirror when the native connection ends. */
  stopAll(detail: string): void {
    for (const key of [...this.live.keys()]) this.settle(key, { status: 'killed', detail })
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
          this.live.set(key, { jobId: job.id, settle: outcome => { settled.resolve(outcome) } })
          return {
            cancel: () => { this.stopNativeTask(taskId) },
            done: settled.promise,
          }
        },
      })
    } catch (error: unknown) {
      // No controller serves this Session's composition: the tasks stay in the
      // transcript alone, which is the pre-existing behavior.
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

/**
 * Decode one notice body as a task frame.
 * @param text - notice text, normally the CLI frame as JSON.
 * @returns the frame, or undefined when the text is not a task object.
 */
function parseFrame(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined
  } catch {
    // A notice that is not JSON is a native text input, not task metadata.
    return undefined
  }
}
