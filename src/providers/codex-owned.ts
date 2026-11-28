/**
 * Follow one turn that another Codex client runs because it owns the thread.
 * DSH asks that client to start the turn through the local IPC router and then
 * projects the owner's own turn record, which stays readable while the owner
 * holds the app-server writer. Content arrives at item granularity rather than
 * token by token: the owner streams deltas inside its own client, and the
 * durable items are what this follower can see.
 * @module dsh-federated-harness/providers/codex-owned
 */

import { randomUUID } from 'node:crypto'
import type { HarnessEvent } from '../contracts.ts'
import type { CodexIpcClient, CodexIpcInput } from './codex-ipc.ts'
import { codexItemEvents, type CodexTurnSnapshot } from './codex-protocol.ts'

/** How a followed turn ended. */
export type CodexOwnedTurnStatus = 'completed' | 'interrupted' | 'failed'

/** Everything one followed turn needs besides the owner's IPC client. */
export interface CodexOwnedTurnOptions {
  readonly threadId: string
  readonly text: string
  readonly input: readonly CodexIpcInput[]
  readonly cwd: string
  readonly model?: string
  readonly effort?: string
  readonly signal: AbortSignal
  readonly emit: (event: HarnessEvent) => void
  readonly onPromptAccepted?: () => void
  readonly ipc: Pick<CodexIpcClient, 'startTurn' | 'steerTurn' | 'interruptTurn'>
  /** Read-only turn history; the app-server serves it while another client owns the writer. */
  readonly readTurns: (threadId: string, limit: number) => Promise<readonly CodexTurnSnapshot[]>
  /** Wait between history reads; defaults to {@link DEFAULT_POLL_MS}. */
  readonly pollMs?: number
}

/** Index reads are cheap, and a sub-second wait keeps the transcript responsive. */
const DEFAULT_POLL_MS = 700

/** How long the owner may take to register the turn before the follower gives up. */
const START_TIMEOUT_MS = 60_000

/** Turns read per poll; one is enough, but a small page tolerates a raced start. */
const TURNS_PAGE = 4

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Ask the thread's owner to run one turn and project that turn into DSH.
 * @param options - Turn input, the owner's IPC client, and the read-only history source.
 * @returns How the owner's turn ended.
 * @throws {Error} when no owner picks the turn up, or the owner reports failure.
 */
export async function runOwnedTurn(
  options: CodexOwnedTurnOptions,
): Promise<{ readonly status: CodexOwnedTurnStatus; readonly turnId: string | undefined }> {
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS
  const before = await options.readTurns(options.threadId, 1)
  const baseline = before[0]?.id
  await options.ipc.startTurn(options.threadId, {
    input: options.input,
    cwd: options.cwd,
    text: options.text,
    clientUserMessageId: randomUUID(),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
  })

  options.onPromptAccepted?.()
  const emitted = new Set<string>()
  const deadline = Date.now() + START_TIMEOUT_MS
  let current: CodexTurnSnapshot | undefined
  for (;;) {
    if (options.signal.aborted) {
      await options.ipc.interruptTurn(options.threadId, current?.id).catch(() => {})
      return { status: 'interrupted', turnId: current?.id }
    }
    let turns: readonly CodexTurnSnapshot[]
    try {
      turns = await options.readTurns(options.threadId, TURNS_PAGE)
    } catch (error: unknown) {
      // The caller's abort also cancels the read that observes the turn, and
      // the owner still has to be told to stop.
      if (!options.signal.aborted) throw error
      await options.ipc.interruptTurn(options.threadId, current?.id).catch(() => {})
      return { status: 'interrupted', turnId: current?.id }
    }
    const candidate = turns.find(turn => turn.id !== baseline)
    if (candidate === undefined) {
      if (Date.now() > deadline) {
        throw new Error('federated-harness: the Codex owner accepted the turn but never recorded it')
      }
      await delay(pollMs, options.signal)
      continue
    }
    current = candidate
    for (const item of candidate.items) {
      const id = typeof item.id === 'string' ? item.id : undefined
      if (id === undefined) continue
      for (const event of codexItemEvents(item, { cwd: options.cwd })) {
        const key = `${id}:${event.type}`
        if (emitted.has(key)) continue
        emitted.add(key)
        options.emit(event)
      }
    }
    if (candidate.status !== 'inProgress') {
      const status: CodexOwnedTurnStatus = candidate.status === 'interrupted'
        ? 'interrupted'
        : candidate.status === 'failed' ? 'failed' : 'completed'
      return { status, turnId: candidate.id }
    }
    await delay(pollMs, options.signal)
  }
}

/**
 * Ask the owner to fold one message into the turn it is running.
 * @param ipc - Connected owner client.
 * @param options - Thread, message, and workspace.
 * @returns Nothing once the owner accepted the message.
 */
export async function steerOwnedTurn(
  ipc: Pick<CodexIpcClient, 'steerTurn'>,
  options: {
    readonly threadId: string
    readonly text: string
    readonly input: readonly CodexIpcInput[]
    readonly cwd: string
  },
): Promise<void> {
  await ipc.steerTurn(options.threadId, {
    input: options.input,
    cwd: options.cwd,
    text: options.text,
    clientUserMessageId: randomUUID(),
  })
}
