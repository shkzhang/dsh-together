import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import type { Session } from '@deepseek-ai/dsh-session'
import { codexForkSeedItem, codexTurnForNativeItem } from '../src/codex-fork.ts'
import { forkCodexThread } from '../src/providers/codex-fork.ts'
import { FederatedStateStore } from '../src/state.ts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'together-codex-fork-'))
  roots.push(root)
  return root
}

function codexAnswer(id: string, phase = 'final'): object {
  return {
    type: 'assistant/message',
    seq: 0,
    time: 0,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: {
          kind: 'model',
          provider: 'federated/codex',
          model: 'gpt-5.6-luna',
          replayState: { schema: 'dsh.federated.replay.v1', harness: 'codex', nativeMessageId: id, phase },
        },
      },
      stream: [],
    },
  }
}

function fence(codexId: string, options: { reason?: string; cut?: 'turn-end' | 'mid-turn'; phase?: string } = {}): Session {
  const reason = options.reason ?? 'blocked'
  const prefix: object[] = options.cut === 'mid-turn'
    ? [{ type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } }, codexAnswer(codexId)]
    : [
        { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } },
        codexAnswer(codexId, options.phase ?? 'final'),
        { type: 'step/end', seq: 1, time: 0, data: { turn: 1, step: 1 } },
        { type: 'turn/end', seq: 2, time: 0, data: { turn: 1, reason: { kind: reason } } },
      ]
  const events = [
    ...prefix,
    { type: 'session/end-seed', seq: prefix.length, time: 0, data: { inherited: true } },
    // The fork's own first input is outside the inherited prefix.
    { type: 'user/message', seq: prefix.length + 1, time: 0, data: { content: [] } },
  ]
  return {
    id: 'fork-child',
    header: { cwd: '/tmp', isSeeded: true },
    inheritedEventCount: prefix.length,
    snapshotEvents: () => events,
  } as unknown as Session
}

describe('Codex seeded fork detection', () => {
  it('accepts a prefix that ends with a completed Codex final answer', () => {
    expect(codexForkSeedItem(fence('msg_final', { reason: 'completed' }))).toBe('msg_final')
  })

  it('accepts the normal blocked ending together uses for external legs', () => {
    expect(codexForkSeedItem(fence('msg_final', { reason: 'blocked' }))).toBe('msg_final')
  })

  it('rejects an open cut, where the fork closes synthetic rows after the marker', () => {
    expect(codexForkSeedItem(fence('msg_final', { cut: 'mid-turn' }))).toBeUndefined()
  })

  it('rejects aborted turns and paraphrase-only answers', () => {
    expect(codexForkSeedItem(fence('msg_final', { reason: 'aborted' }))).toBeUndefined()
    expect(codexForkSeedItem(fence('msg_commentary', { phase: 'commentary' }))).toBeUndefined()
  })

  it('rejects a DSH-owned answer or trailing native tool work', () => {
    const dsh = fence('msg_final')
    ;(dsh.snapshotEvents() as any[]).find(e => e.type === 'assistant/message').data.message.source.provider = 'deepseek'
    expect(codexForkSeedItem(dsh)).toBeUndefined()
    const trailing = fence('msg_final')
    const events = trailing.snapshotEvents() as any[]
    events.splice(trailing.inheritedEventCount - 1, 0, { type: 'tool/call', seq: 99, time: 0, data: { name: 'bash', callId: 'codex:exec-1' } })
    ;(trailing as any).inheritedEventCount += 1
    expect(codexForkSeedItem(trailing)).toBeUndefined()
  })
})

describe('Codex rollout item to turn mapping', () => {
  async function rollout(threadId = 'thread-1'): Promise<string> {
    const root = await workspace()
    const path = join(root, `rollout-2026-12-23T22-55-03-${threadId}.jsonl`)
    const rows = [
      { type: 'session_meta', payload: { id: threadId } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-1', item: { type: 'AgentMessage', id: 'msg_a' } } },
      { type: 'event_msg', payload: { type: 'item_started', turn_id: 'turn-2', item: { type: 'McpToolCall', id: 'exec_b' } } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-2', item: { type: 'McpToolCall', id: 'exec_b' } } },
      // Copying an id as prose is not an item record.
      { type: 'response_item', payload: { type: 'message', id: 'msg_note', content: [{ type: 'output_text', text: 'msg_a' }] } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-2', item: { type: 'AgentMessage', id: 'msg_c' } } },
    ]
    await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    return path
  }

  it('maps a completed native item to its own turn, ignoring prose and started rows', async () => {
    const path = await rollout()
    await expect(codexTurnForNativeItem(path, 'thread-1', 'msg_a')).resolves.toBe('turn-1')
    await expect(codexTurnForNativeItem(path, 'thread-1', 'exec_b')).resolves.toBe('turn-2')
    await expect(codexTurnForNativeItem(path, 'thread-1', 'msg_c')).resolves.toBe('turn-2')
    await expect(codexTurnForNativeItem(path, 'thread-1', 'msg_missing')).resolves.toBeUndefined()
  })

  it('refuses a rollout owned by another thread or absent from disk', async () => {
    const path = await rollout()
    await expect(codexTurnForNativeItem(path, 'thread-other', 'msg_a')).resolves.toBeUndefined()
    await expect(codexTurnForNativeItem(join(await workspace(), 'rollout-missing-x.jsonl'), 'x', 'msg_a'))
      .resolves.toBeUndefined()
  })

  it('only JSON-parses lines that match the byte needle instead of scanning every trailing line', async () => {
    const root = await workspace()
    const path = join(root, 'rollout-2026-12-23T22-55-03-thread-scan.jsonl')
    const rows = [
      JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-1', item: { type: 'AgentMessage', id: 'msg_hit' } } }),
      ...Array.from({ length: 50 }, (_, idx) => JSON.stringify({ type: 'response_item', idx, text: `unrelated-${idx}` })),
    ]
    await writeFile(path, rows.join('\n') + '\n')
    const spy = vi.spyOn(JSON, 'parse')
    try {
      await expect(codexTurnForNativeItem(path, 'thread-scan', 'msg_hit')).resolves.toBe('turn-1')
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('Codex inherited fork discovery', () => {
  async function mount() {
    const root = await workspace()
    const parentId = 'fork-parent'
    const path = join(root, `rollout-2026-12-23T22-55-03-thread-1.jsonl`)
    await writeFile(path, [
      JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'cut-turn', item: { type: 'AgentMessage', id: 'msg_cut' } } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'later-turn', item: { type: 'AgentMessage', id: 'msg_later' } } }),
    ].join('\n') + '\n')
    const state = {
      schema: 'dsh.federated.state.v1', dshSessionId: parentId, selected: { harness: 'codex', mode: 'default' },
      bindings: { codex: {
        nativeSessionId: 'thread-1', cursor: 0, updatedAt: '2026-12-23T00:00:00.000Z',
        turnId: 'later-turn', transcriptPath: path, projectedEvents: 10,
      } },
      lastRunHarness: 'codex', handoffRequired: false, updatedAt: '2026-12-23T00:00:00.000Z',
    }
    const dir = join(root, '.federated', parentId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'state.v1.json'), JSON.stringify(state))
    const store = new FederatedStateStore('.federated', 'dsh', 'default')
    const child = { id: 'fork-child', header: { cwd: root, isSeeded: true }, inheritedEventCount: 8 } as unknown as Session
    return { root, child, store, parentId }
  }

  it('finds the parent thread and exact cut turn even after the parent advanced', async () => {
    const { child, store } = await mount()
    const found = await store.codexInheritedFork(child, 'msg_cut')
    expect(found?.lastTurnId).toBe('cut-turn')
    expect(found?.threadId).toBe('thread-1')
  })

  it('maps the newer item to its turn and ignores an unknown one', async () => {
    const { child, store } = await mount()
    await expect(store.codexInheritedFork(child, 'msg_later')).resolves.toMatchObject({ lastTurnId: 'later-turn' })
    await expect(store.codexInheritedFork(child, 'msg_unknown')).resolves.toBeUndefined()
  })

  it('refuses conflicting turn evidence from two candidate threads', async () => {
    const { root, child, store, parentId } = await mount()
    const other = 'fork-parent-2'
    const otherPath = join(root, 'rollout-2026-12-23T22-55-04-thread-2.jsonl')
    await writeFile(otherPath, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'other-turn', item: { type: 'AgentMessage', id: 'msg_cut' } } }) + '\n')
    const dir = join(root, '.federated', other)
    await mkdir(dir, { recursive: true })
    const first = JSON.parse(await readFile(join(root, '.federated', parentId, 'state.v1.json'), 'utf8'))
    await writeFile(join(dir, 'state.v1.json'), JSON.stringify({
      ...first, dshSessionId: other,
      bindings: { codex: { ...first.bindings.codex, nativeSessionId: 'thread-2', transcriptPath: otherPath } },
    }))
    await expect(store.codexInheritedFork(child, 'msg_cut')).resolves.toBeUndefined()
  })

  it('resolves parentSession directly in O(1) without scanning unrelated siblings', async () => {
    const { root, store, parentId } = await mount()
    const unrelatedDir = join(root, '.federated', 'unrelated-session')
    await mkdir(unrelatedDir, { recursive: true })
    await writeFile(join(unrelatedDir, 'state.v1.json'), 'not-json')
    const childWithParent = {
      id: 'fork-child-direct',
      header: { cwd: root, isSeeded: true, parentSession: parentId },
      inheritedEventCount: 8,
    } as unknown as Session
    const found = await store.codexInheritedFork(childWithParent, 'msg_cut')
    expect(found).toEqual({ threadId: 'thread-1', lastTurnId: 'cut-turn' })
  })
})

describe('Codex thread/fork protocol helper', () => {
  function fakeServer(outcomes: { fork?: (params: any) => any } = {}) {
    const input = new PassThrough()
    const output = new PassThrough()
    const transport = new JsonRpcLineTransport(input, output)
    const requests: Array<{ method: string; params: any }> = []
    const send = (frame: object) => input.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    output.on('data', chunk => {
      const frame = JSON.parse(String(chunk))
      if (frame.id === undefined) return
      requests.push({ method: frame.method, params: frame.params })
      if (frame.method === 'initialize') {
        queueMicrotask(() => send({ id: frame.id, result: { userAgent: 'test' } }))
      } else if (frame.method === 'thread/fork') {
        queueMicrotask(() => {
          const result = outcomes.fork?.(frame.params)
          if (result?.error !== undefined) send({ id: frame.id, error: result.error })
          else send({ id: frame.id, result })
        })
      } else {
        queueMicrotask(() => send({ id: frame.id, result: {} }))
      }
    })
    return {
      transport, requests,
      close: () => { transport.close(); input.end(); output.end() },
    }
  }

  it('requests an independent fork through the inclusive lastTurnId', async () => {
    const server = fakeServer({ fork: () => ({ thread: { id: 'thread-2', forkedFromId: 'thread-1', path: 'rollout-new-thread-2.jsonl', model: 'gpt-test' } }) })
    try {
      const result = await forkCodexThread(server.transport, '0.177.3',
        'thread-1', 'turn-cut', '/tmp/work', new AbortController().signal, 'gpt-test')
      expect(result).toMatchObject({ nativeSessionId: 'thread-2', cursor: 0, transcriptPath: 'rollout-new-thread-2.jsonl', model: 'gpt-test' })
      expect(Date.parse(result.updatedAt)).not.toBeNaN()
      const request = server.requests.find(r => r.method === 'thread/fork')
      expect(request?.params).toEqual({ threadId: 'thread-1', lastTurnId: 'turn-cut', cwd: '/tmp/work', excludeTurns: true, model: 'gpt-test' })
    } finally { server.close() }
  })

  it('rejects a server that returns the source thread or a different source', async () => {
    for (const thread of [{ id: 'thread-1' }, { id: 'thread-2', forkedFromId: 'another' }, undefined]) {
      const server = fakeServer({ fork: () => ({ thread }) })
      try {
        await expect(forkCodexThread(server.transport, '0.177.3',
          'thread-1', 'turn-cut', '/tmp/work', new AbortController().signal)).rejects.toThrow(/thread|fork/u)
      } finally { server.close() }
    }
  })

  it('surfaces app-server refusals so the caller can fall back to a handoff', async () => {
    const server = fakeServer({ fork: () => ({ error: { code: -32000, message: 'turn not completed' } }) })
    try {
      await expect(forkCodexThread(server.transport, '0.177.3',
        'thread-1', 'turn-cut', '/tmp/work', new AbortController().signal)).rejects.toThrow(/turn not completed|thread\/fork/u)
    } finally { server.close() }
  })
})
