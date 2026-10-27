import { describe, expect, it } from 'vitest'
import { PassThrough } from 'node:stream'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { CodexAppServerProtocol } from '../src/providers/codex-protocol.ts'

interface ProtocolFacts {
  readonly nativeSessionId: string
  readonly model?: string
  readonly transcriptPath?: string
}

/**
 * Drive one protocol turn against a scripted app-server: initialize, thread
 * create, one turn that ends with the given terminal notification.
 */
async function scriptedTurn(options: {
  readonly terminal: 'turn/completed' | 'turn/failed'
  readonly onThread?: (facts: ProtocolFacts) => void
}): Promise<unknown> {
  const clientInput = new PassThrough()
  const clientOutput = new PassThrough()
  const server = new JsonRpcLineTransport(clientOutput, clientInput)
  server.onRequest(async method => {
    switch (method) {
      case 'initialize':
        return { userAgent: 'fake-codex' }
      case 'thread/start':
        return { thread: { id: 'thread-early', model: 'gpt-test', path: '/tmp/thread.jsonl' } }
      case 'turn/start': {
        server.notify('item/completed', {
          threadId: 'thread-early',
          turnId: 'turn-early',
          item: { id: 'message-1', type: 'agentMessage', phase: 'final_answer', text: 'Done.' },
        })
        if (options.terminal === 'turn/completed') {
          server.notify('turn/completed', { threadId: 'thread-early', turn: { id: 'turn-early', status: 'completed' } })
        } else {
          // A failed turn still arrives on turn/completed; the status carries it.
          server.notify('turn/completed', { threadId: 'thread-early', turn: { id: 'turn-early', status: 'failed' } })
        }
        return { turn: { id: 'turn-early' } }
      }
      default:
        throw new Error(`unexpected request ${method}`)
    }
  })
  server.start()
  const protocol = new CodexAppServerProtocol(clientInput, clientOutput, {
    cwd: '/workspace',
    clientVersion: 'test-cli',
    permission: { sandbox: 'workspace-write', approval: 'ask', autoApprove: false },
    mode: 'default',
    interaction: { approve: async () => true, ask: async () => ({ selected: [] }) },
    signal: new AbortController().signal,
    emit: () => {},
    stallMs: 60_000,
    streamAttempts: 1,
    ...(options.onThread === undefined ? {} : { onThread: options.onThread }),
  })
  try {
    await protocol.initialize()
    return await protocol.run('do the work', [])
  } finally {
    protocol.close()
    server.close()
    clientInput.destroy()
    clientOutput.destroy()
  }
}

describe('Codex early thread identity', () => {
  it('reports the thread facts through onThread before a completed turn settles', async () => {
    const reports: ProtocolFacts[] = []
    const result = await scriptedTurn({
      terminal: 'turn/completed',
      onThread: facts => { reports.push(facts) },
    }) as { nativeSessionId: string }
    expect(result.nativeSessionId).toBe('thread-early')
    expect(reports).toEqual([{ nativeSessionId: 'thread-early', model: 'gpt-test', transcriptPath: '/tmp/thread.jsonl' }])
  })

  it('reports the thread facts before a failed turn throws, so the identity survives the failure', async () => {
    const reports: ProtocolFacts[] = []
    await expect(scriptedTurn({
      terminal: 'turn/failed',
      onThread: facts => { reports.push(facts) },
    })).rejects.toThrow(/status failed/u)
    // The failure must not lose the thread the product already owns: the next
    // message resumes this thread instead of handing off to a fresh one.
    expect(reports).toEqual([{ nativeSessionId: 'thread-early', model: 'gpt-test', transcriptPath: '/tmp/thread.jsonl' }])
  })
})
