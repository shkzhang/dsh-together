import { EventEmitter } from 'node:events'
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import {
  scrubbedParentEnv,
  type SubprocessHandle,
  type SubprocessOutcome,
  type SubprocessOutputReader,
  type SubprocessSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'

/** Encode the SDK's replacement environment as an explicit subprocess overlay. */
export function claudeEnvironmentOverlay(env: SpawnOptions['env']): NodeJS.ProcessEnv {
  const overlay: NodeJS.ProcessEnv = { ...env }
  for (const name of Object.keys(scrubbedParentEnv())) {
    if (!(name in env)) overlay[name] = undefined
  }
  return overlay
}

/** Translate one Claude Agent SDK spawn request to DSH's managed subprocess seam. */
export function claudeSpawnSpec(options: SpawnOptions, graceMs: number): SubprocessSpawnSpec {
  if (options.cwd === undefined || options.cwd.length === 0) {
    throw new Error('federated-harness: Claude SDK spawn omitted its workspace')
  }
  return {
    argv: [options.command, ...options.args],
    cwd: options.cwd,
    // stderr carries the CLI's own diagnostics — including the upstream error
    // text behind each retry — so the provider reads it instead of forwarding
    // it to the host log.
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 64 * 1024 } },
    graceMs,
    signal: options.signal,
    env: claudeEnvironmentOverlay(options.env),
  }
}

/**
 * Bounded stderr tail assembled from collect-mode delta reads. The Claude
 * spawn spec collects stderr (`{ maxBytes }`), so the raw `handle.stderr`
 * stream never exists; the reader behind `collected.stderr` hands out
 * `readFrom(offset)` deltas instead, and each SDK message pulls the newest
 * delta so a retry row can carry the CLI's own failure line.
 */
export class CollectedStderrTail {
  private reader: SubprocessOutputReader | undefined
  private offset = 0
  private tail = ''

  /**
   * Follow one newly spawned child's collected stderr. A later spawn replaces
   * the followed reader: the newest process is the one whose failure a retry
   * would explain.
   * @param handle - child spawned with a collected stderr.
   */
  follow(handle: Pick<SubprocessHandle, 'collected'>): void {
    const reader = handle.collected.stderr
    if (reader !== undefined) {
      this.reader = reader
      this.offset = 0
    }
  }

  /**
   * Pull the unread delta into the bounded tail.
   * @returns the retained tail, newest bytes last.
   */
  refresh(): string {
    const reader = this.reader
    if (reader === undefined) return this.tail
    const read = reader.readFrom(this.offset)
    this.offset = read.nextOffset
    if (read.text.length > 0) this.tail = `${this.tail}${read.text}`.slice(-4_000)
    return this.tail
  }
}

/** SDK-facing process view backed by DSH's managed process-range owner. */
export class ManagedClaudeProcess implements SpawnedProcess {  readonly stdin
  readonly stdout
  private readonly events = new EventEmitter()
  private outcomeValue: SubprocessOutcome | undefined
  private killRequested = false

  constructor(private readonly child: SubprocessHandle) {
    this.stdin = child.stdin as NonNullable<SubprocessHandle['stdin']>
    this.stdout = child.stdout as NonNullable<SubprocessHandle['stdout']>
    this.events.on('error', () => {})
    void child.done.then(
      (outcome) => {
        this.outcomeValue = outcome
        this.events.emit('exit', outcome.exitCode, outcome.signal)
      },
      (error: unknown) => {
        this.events.emit('error', error instanceof Error ? error : new Error(String(error)))
      },
    )
  }

  get killed(): boolean {
    return this.killRequested
  }

  get exitCode(): number | null {
    return this.outcomeValue?.exitCode ?? null
  }

  get signalCode(): NodeJS.Signals | null {
    return this.outcomeValue?.signal ?? null
  }

  kill(_signal: NodeJS.Signals): boolean {
    if (this.killRequested || this.outcomeValue !== undefined) return false
    this.killRequested = true
    this.child.terminate()
    return true
  }

  on(
    event: 'exit' | 'error',
    listener: ((code: number | null, signal: NodeJS.Signals | null) => void) | ((error: Error) => void),
  ): void {
    this.events.on(event, listener)
  }

  once(
    event: 'exit' | 'error',
    listener: ((code: number | null, signal: NodeJS.Signals | null) => void) | ((error: Error) => void),
  ): void {
    this.events.once(event, listener)
  }

  off(
    event: 'exit' | 'error',
    listener: ((code: number | null, signal: NodeJS.Signals | null) => void) | ((error: Error) => void),
  ): void {
    this.events.off(event, listener)
  }
}
