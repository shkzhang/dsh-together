/** One external turn owns one native admission and drains accepted IPC before disposal. */
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync, renameSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
export interface ToolAdmission {
  view(scope?: unknown): ReadonlyMap<string, unknown>
  dispose(): void
}
export interface NativeToolSelection { provider: string; model: string; reasoningEffort?: string }
export function nativeToolSelection(input: Partial<NativeToolSelection> | undefined): NativeToolSelection {
  if (typeof input?.provider !== 'string' || input.provider === '' || typeof input.model !== 'string' || input.model === '') {
    throw new Error('native tool admission requires the captured native provider/model selection')
  }
  return { provider: input.provider, model: input.model,
    ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }) }
}
export function publishTurnManifest(directory: string, sessionId: string, turnId: string, tools: readonly unknown[]): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, `.shared-tools-${turnId}.tmp`)
  try {
    writeFileSync(temporary, JSON.stringify({ sessionId, turnId, tools }) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(temporary, join(directory, 'shared-tools.json'))
  } finally { rmSync(temporary, { force: true }) }
}
export function invalidateTurnManifest(directory: string, turnId: string): void {
  const path = join(directory, 'shared-tools.json')
  try {
    // Synchronous compare/remove cannot interleave another turn's publish in this process.
    if (JSON.parse(readFileSync(path, 'utf8')).turnId === turnId) rmSync(path, { force: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}
/** Both root and member provider bodies use this exact finally boundary. */
export async function runAdmittedTurn<T, R>(turn: T, work: () => Promise<R>, close: (turn: T) => Promise<void>): Promise<R> {
  try { return await work() }
  finally { await close(turn) }
}
/** Prompt only for a tool successfully published for this exact turn. */
export function sharedPlanExitNote(mode: string, harness: string, lease: SharedToolLease): string {
  return mode === 'plan' && harness === 'codex' && lease.publishedTools.has('exit_plan_mode')
    ? '\n\nYou are in plan mode. When your plan is complete, submit it with the dt_exit_plan_mode tool (its only and final call); the user reviews it there, and leaving plan mode follows the approval.'
    : ''
}
/** Default bound for draining in-flight shared tool calls when an external turn closes. */
export const DEFAULT_CLOSE_DRAIN_TIMEOUT_MS = 2_000

export class SharedToolLease {
  readonly turnId = randomUUID()
  readonly pending = new Set<Promise<unknown>>()
  accepting = false
  publishedTools: ReadonlySet<string> = new Set()
  /** Dynamic category labels for non-core deferred tools published this turn. */
  deferredCategories: readonly string[] = []
  admission: ToolAdmission | undefined
  private readonly controller = new AbortController()
  private closing: Promise<void> | undefined
  readonly sessionId: string
  readonly directory: string
  private readonly closeDrainTimeoutMs: number
  constructor(sessionId: string, directory: string, closeDrainTimeoutMs = DEFAULT_CLOSE_DRAIN_TIMEOUT_MS) {
    this.sessionId = sessionId
    this.directory = directory
    this.closeDrainTimeoutMs = closeDrainTimeoutMs
  }
  /** Aborted when `close()` drain times out (or completes) so orphaned shared tool calls cannot hang forever. */
  get signal(): AbortSignal { return this.controller.signal }
  // track() stops new intake; work already accepted may validate after close begins.
  assertAcceptedRequest(request: { sessionId?: unknown; turnId?: unknown }): void {
    if (request.sessionId !== this.sessionId || request.turnId !== this.turnId) {
      throw new Error('shared tool request is missing or belongs to an expired session/turn')
    }
  }
  track<T>(work: () => Promise<T>): Promise<T> {
    if (!this.accepting) return Promise.reject(new Error('external tool turn has ended'))
    const result = Promise.resolve().then(work)
    this.pending.add(result)
    void result.finally(() => { this.pending.delete(result) }).catch(() => {})
    return result
  }
  close(): Promise<void> {
    this.accepting = false
    return this.closing ??= (async () => {
      if (this.pending.size > 0) {
        const drained = Promise.allSettled([...this.pending])
        if (this.closeDrainTimeoutMs > 0 && Number.isFinite(this.closeDrainTimeoutMs)) {
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              drained,
              new Promise<void>((resolve) => {
                timer = setTimeout(() => {
                  if (!this.controller.signal.aborted) {
                    this.controller.abort(new Error('external tool turn has ended'))
                  }
                  resolve()
                }, this.closeDrainTimeoutMs)
                timer.unref?.()
              }),
            ])
          } finally {
            if (timer !== undefined) clearTimeout(timer)
          }
        } else {
          await drained
        }
      }
      if (!this.controller.signal.aborted) {
        this.controller.abort(new Error('external tool turn has ended'))
      }
      try { this.admission?.dispose() }
      finally { invalidateTurnManifest(this.directory, this.turnId) }
    })()
  }
}
