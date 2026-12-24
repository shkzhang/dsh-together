/** Fork an independent Codex thread through the app-server protocol, never a prompt. */
import type { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import type { HarnessBinding } from '../contracts.ts'
import { codexInitializeParams } from './codex-protocol.ts'

interface CodexThreadFacts {
  readonly id?: unknown
  readonly forkedFromId?: unknown
  readonly path?: unknown
  readonly model?: unknown
}

/**
 * Create a new Codex thread from an existing thread's history through one
 * completed turn. The source thread stays untouched; the new id owns all later
 * turns of this conversation, so parent and fork never share a writer.
 *
 * @param transport - Unstarted app-server line transport.
 * @param clientVersion - Selected Codex distribution version for the handshake.
 * @param threadId - Source thread to copy.
 * @param lastTurnId - Inclusive completed turn boundary in the source thread.
 * @param cwd - Workspace for the new thread.
 * @param signal - Cancellation and timeout forwarded to the app-server.
 * @param model - Explicit model selected for this conversation, when any.
 * @returns Binding fields naming the independent native thread.
 */
export async function forkCodexThread(
  transport: JsonRpcLineTransport,
  clientVersion: string,
  threadId: string,
  lastTurnId: string,
  cwd: string,
  signal: AbortSignal,
  model?: string,
): Promise<HarnessBinding> {
  signal.throwIfAborted()
  if (lastTurnId === '') throw new Error('Codex thread fork requires a completed turn boundary')
  transport.start()
  await transport.request('initialize', codexInitializeParams(clientVersion), signal)
  transport.notify('initialized')
  await transport.flush()
  const response = await transport.request('thread/fork', {
    threadId,
    lastTurnId,
    cwd,
    excludeTurns: true,
    ...(model === undefined ? {} : { model }),
  }, signal) as { readonly thread?: CodexThreadFacts } | undefined
  const thread = response?.thread
  if (typeof thread?.id !== 'string' || thread.id === '' || thread.id === threadId) {
    throw new Error('Codex returned no new thread for the fork')
  }
  if (thread.forkedFromId !== undefined && thread.forkedFromId !== threadId) {
    throw new Error('Codex forked a different thread')
  }
  return {
    nativeSessionId: thread.id,
    cursor: 0,
    updatedAt: new Date().toISOString(),
    ...(typeof thread.model === 'string' && thread.model !== '' ? { model: thread.model } : {}),
    ...(typeof thread.path === 'string' && thread.path !== '' ? { transcriptPath: thread.path } : {}),
  }
}
