import { PassThrough } from 'node:stream'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import type { HarnessEvent } from '../src/contracts.ts'
import { CodexAppServerProtocol } from '../src/providers/codex-protocol.ts'
const usage = (inputTokens: unknown, turnId = 'turn') => ({ threadId: 'thread', turnId,
  tokenUsage: { last: { inputTokens, cachedInputTokens: 10, outputTokens: 2 }, total: { inputTokens: 1000, outputTokens: 100 }, modelContextWindow: 2000 } })
const compact = (id = 'compact') => ({ threadId: 'thread', turnId: 'turn', item: { type: 'contextCompaction', id } })
const legacy = { threadId: 'thread', turnId: 'turn' }
/** Fake JSON-RPC server exercises actual protocol confirmation and billing isolation. */
export async function protocolTurn(emit: (event: HarnessEvent) => void) {
  const input = new PassThrough(), output = new PassThrough()
  const server = new JsonRpcLineTransport(output, input)
  server.onRequest(async method => {
    if (method === 'initialize') return {}
    if (method === 'thread/start') return { thread: { id: 'thread' }, model: 'gpt-5.6-luna' }
    if (method === 'turn/start') {
      for (const [method, params] of [
        ['thread/tokenUsage/updated', usage(100)], ['thread/compacted', legacy],
        ['thread/tokenUsage/updated', usage(25)], ['item/completed', compact()],
      ] as const) server.notify(method, params)
      server.notify('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } })
      return { turn: { id: 'turn' } }
    }
    return { data: [] }
  })
  server.start()
  const protocol = new CodexAppServerProtocol(input, output, {
    clientVersion: '0.123.4', cwd: '/workspace', model: 'gpt-5.6-luna', mode: 'default',
    permission: { sandbox: 'workspace-write', approval: 'ask' }, signal: new AbortController().signal,
    interaction: { approve: async () => false, ask: async () => ({ selected: [] }) }, emit, stallMs: 60000, streamAttempts: 1,
  })
  try { await protocol.initialize(); await protocol.run('fixture'); return protocol.usage }
  finally { protocol.close(); server.close(); input.destroy(); output.destroy() }
}
