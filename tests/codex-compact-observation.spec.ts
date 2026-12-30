import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { compactCodexThread } from '../src/providers/codex-compact.ts'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'

describe('manual Codex compaction completion contract', () => {
  it.each(['modern', 'legacy', 'missing item', 'failed item', 'item error', 'failed turn', 'wrong item turn'])('requires successful matching item plus turn: %s', async outcome => {
    const input = new PassThrough(), output = new PassThrough()
    const transport = new JsonRpcLineTransport(input, output)
    const server = new JsonRpcLineTransport(output, input)
    server.onRequest(async method => {
      if (method === 'thread/resume') return { thread: { id: 'thread' } }
      if (method === 'thread/compact/start') {
        server.notify('turn/started', { threadId: 'thread', turn: { id: 'turn' } })
        if (outcome !== 'missing item') server.notify('item/completed', {
          threadId: 'thread', turnId: outcome === 'wrong item turn' ? 'wrong' : 'turn',
          item: { type: 'contextCompaction', ...(outcome === 'legacy' ? {} : { id: 'compaction' }),
            ...(outcome === 'failed item' ? { status: 'failed' } : {}), ...(outcome === 'item error' ? { error: { message: 'failed' } } : {}) },
        })
        server.notify('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: outcome === 'failed turn' ? 'failed' : 'completed' } })
      }
      return {}
    })
    server.start()
    try {
      const result = compactCodexThread(transport, '0.123.4', 'thread', '/workspace', new AbortController().signal)
      if (outcome === 'modern' || outcome === 'legacy') await expect(result).resolves.toBeUndefined()
      else await expect(result).rejects.toThrow('did not confirm')
    } finally { transport.close(); server.close(); input.destroy(); output.destroy() }
  })
})
