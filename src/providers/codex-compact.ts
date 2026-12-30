import { completedCompactionItem } from './codex-context.ts'
/** Codex manual compaction uses app-server maintenance, never a slash prompt or a shell command. */
import type { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { codexInitializeParams } from './codex-protocol.ts'

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

/** Resume an existing thread and require both its compaction item and its successful turn end. */
export async function compactCodexThread(transport: JsonRpcLineTransport, clientVersion: string,
  threadId: string, cwd: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  transport.start()
  await transport.request('initialize', codexInitializeParams(clientVersion), signal)
  transport.notify('initialized')
  await transport.flush()
  const response = await transport.request('thread/resume', { threadId, cwd, excludeTurns: true }, signal)
  if (record(record(response)?.thread)?.id !== threadId) throw new Error('Codex resumed a different thread')
  let turnId: string | undefined
  let compacted = false
  const done = Promise.withResolvers<void>()
  const abort = () => done.reject(signal.reason)
  signal.throwIfAborted()
  signal.addEventListener('abort', abort, { once: true })
  transport.onNotification((method, params) => {
    if (params.threadId !== threadId) return
    const turn = record(params.turn)
    if (method === 'turn/started' && !turnId && typeof turn?.id === 'string') turnId = turn.id
    if (!turnId) return
    if (method === 'item/completed' && params.turnId === turnId && completedCompactionItem(params.item, false)) compacted = true
    if (method === 'turn/completed' && turn?.id === turnId) {
      if (turn.status === 'completed' && compacted) done.resolve()
      else done.reject(new Error(`Codex did not confirm compaction (${String(turn.status)})`))
    }
  })
  try {
    await Promise.all([transport.request('thread/compact/start', { threadId }, signal), done.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
