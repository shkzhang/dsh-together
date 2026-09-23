/**
 * External-subagent read-only projection: Agent calls create real DSH children
 * (origin subagent, parentSession = the federated session, one-shot descriptor
 * labeled from the delegation), sidechain frames land as durable rows, the
 * settled result closes the child, and a turn that ends without settling is
 * finalized by dispose.
 */
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ExternalSubagentProjector } from '../src/sidechain.ts'
import { testSession } from './harness.ts'

const PARENT_NATIVE_ID = 'call_00_pcRNZLkb7vgQ8p7w6yof9806'

interface CreatedRequest {
  readonly sessionId: ReturnType<typeof SessionId>
  readonly parentAgent?: Agent
  readonly meta?: { readonly cwd?: string; readonly parentSession?: string; readonly origin?: 'subagent' }
}

/** A registry face recording creation requests; `gate` defers the handle. */
function fakeRegistry(ctx: Context, created: CreatedRequest[]) {
  let release: ((agent: Agent) => void) | undefined
  const gate = new Promise<Agent>((resolve) => { release = resolve })
  return {
    registry: {
      create: async (request: CreatedRequest) => {
        created.push(request)
        const agent = await gate
        return { agent }
      },
    },
    releaseChild: () => {
      const child = testSession('/w', 'projected-child')
      // Stamp the fork lineage the real factory writes, so the catalog row path runs.
      Object.defineProperty(child, 'header', {
        value: { ...child.header, id: child.header.id, createdAt: 1, parentSession: SessionId('parent-x') },
      })
      release?.({ session: child } as unknown as Agent)
      return child
    },
  }
}

function parentAgent(): Agent {
  return { session: testSession('/w', 'parent-x') } as unknown as Agent
}

function sidechainContext(registry: unknown): Context {
  return { get: (name: string) => name === 'agents' ? registry : undefined, logger: { warn() {} } } as unknown as Context
}

const AGENT_ARGS = JSON.stringify({ description: '探查A题B题附件数据', prompt: '只读探查 A 题。' })

async function frame(over: Partial<Parameters<ExternalSubagentProjector['frame']>[0]['frame']> & { kind?: string }) {
  return over as never
}

describe('ExternalSubagentProjector', () => {
  it('creates a subagent child on an Agent call and writes the identity rows', async () => {
    const created: CreatedRequest[] = []
    const { registry, releaseChild } = fakeRegistry(sidechainContext(undefined), created)
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent())
    sink.opened(PARENT_NATIVE_ID, 'Agent', AGENT_ARGS)
    const child = releaseChild()
    await Promise.resolve()
    await Promise.resolve()
    expect(created).toHaveLength(1)
    expect(created[0]?.meta).toMatchObject({ cwd: '/w', parentSession: 'parent-x', origin: 'subagent' })
    const types = child.snapshotEvents().map(event => event.type)
    expect(types).toEqual(['turn/start', 'step/start', 'user/message', 'subagent/descriptor'])
    const descriptor = child.snapshotEvents().find(event => event.type === 'subagent/descriptor') as unknown as {
      data: { version: number; mode: string; label: string }
    }
    expect(descriptor.data).toMatchObject({ version: 3, mode: 'one-shot', label: '探查A题B题附件数据' })
  })

  it('queues frames until creation lands, writes them, and settles with the result', async () => {
    const created: CreatedRequest[] = []
    const { registry, releaseChild } = fakeRegistry(sidechainContext(undefined), created)
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent())
    sink.opened(PARENT_NATIVE_ID, 'Agent', AGENT_ARGS)
    sink.frame({
      type: 'sidechain',
      parent: PARENT_NATIVE_ID,
      frame: {
        kind: 'assistant',
        blocks: [
          { type: 'text', text: '正在列出附件' },
          { type: 'tool-call', id: 'side-tool-1', name: 'bash', arguments: '{"command":"unzip -l"}' } as never,
        ],
      },
    })
    sink.frame({
      type: 'sidechain',
      parent: PARENT_NATIVE_ID,
      frame: { kind: 'tool-result', id: 'side-tool-1', output: 'a.xlsx', isError: false },
    })
    const child = releaseChild()
    sink.settled(PARENT_NATIVE_ID, 'A 题是优化问题。', false)
    // Let the serialized chain drain.
    await new Promise(resolve => { setTimeout(resolve, 0) })
    const rows = child.snapshotEvents().map(event => event.type)
    expect(rows).toEqual([
      'turn/start', 'step/start', 'user/message', 'subagent/descriptor',
      'assistant/message', 'tool/call', 'tool/result', 'assistant/message', 'step/end',
    ])
  })

  it('finalizes an unsettled child on dispose and ignores non-Agent calls', async () => {
    const created: CreatedRequest[] = []
    const { registry, releaseChild } = fakeRegistry(sidechainContext(undefined), created)
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent())
    sink.opened('call_bash_1', 'bash', '{"command":"ls"}')
    expect(created).toHaveLength(0)
    sink.opened(PARENT_NATIVE_ID, 'Agent', AGENT_ARGS)
    const child = releaseChild()
    sink.frame({
      type: 'sidechain',
      parent: PARENT_NATIVE_ID,
      frame: { kind: 'assistant', blocks: [{ type: 'text', text: 'partial' }] },
    })
    sink.dispose()
    await new Promise(resolve => { setTimeout(resolve, 0) })
    const rows = child.snapshotEvents()
    expect(rows.at(-1)?.type).toBe('step/end')
    const lastAssistant = rows.filter(event => event.type === 'assistant/message').at(-1) as unknown as {
      data: { message: { content: { type: string; text: string }[] } }
    }
    expect(lastAssistant.data.message.content[0]?.text).toContain('只读投影的收尾标记')
  })

  it('skips Agent calls without a usable prompt', () => {
    const created: CreatedRequest[] = []
    const { registry } = fakeRegistry(sidechainContext(undefined), created)
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent())
    sink.opened(PARENT_NATIVE_ID, 'Agent', '{}')
    sink.opened(PARENT_NATIVE_ID, 'Agent', 'not-json')
    expect(created).toHaveLength(0)
  })
})

// Keep the frame helper referenced (it only restates the sink's parameter shape).
void frame

describe('settlement racing creation', () => {
  it('writes the closing rows when the result lands before the child exists', async () => {
    const created: CreatedRequest[] = []
    let release: ((agent: Agent) => void) | undefined
    const registry = {
      create: async (request: CreatedRequest) => {
        created.push(request)
        const agent = await new Promise<Agent>((resolve) => { release = resolve })
        return { agent }
      },
    }
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent())
    sink.opened(PARENT_NATIVE_ID, 'Agent', AGENT_ARGS)
    // The parent's result arrives BEFORE the registry resolves the child.
    sink.settled(PARENT_NATIVE_ID, '统计完成：约 27M。', false)
    const child = releaseChildStatic(release)
    await new Promise(resolve => { setTimeout(resolve, 0) })
    const types = child.snapshotEvents().map(event => event.type)
    expect(types).toEqual([
      'turn/start', 'step/start', 'user/message', 'subagent/descriptor',
      'assistant/message', 'step/end',
    ])
    const final = child.snapshotEvents().filter(event => event.type === 'assistant/message').at(-1) as unknown as {
      data: { message: { content: { type: string; text: string }[] } }
    }
    expect(final.data.message.content[0]?.text).toBe('统计完成：约 27M。')
  })

  it('does not duplicate the answer when the last internal row already carries it', async () => {
    const created: CreatedRequest[] = []
    let release: ((agent: Agent) => void) | undefined
    const registry = {
      create: async (request: CreatedRequest) => {
        created.push(request)
        const agent = await new Promise<Agent>((resolve) => { release = resolve })
        return { agent }
      },
    }
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent())
    sink.opened(PARENT_NATIVE_ID, 'Agent', AGENT_ARGS)
    sink.frame({
      type: 'sidechain',
      parent: PARENT_NATIVE_ID,
      frame: { kind: 'assistant', blocks: [{ type: 'text', text: '同一个回答。' }] },
    })
    const child = releaseChildStatic(release)
    sink.settled(PARENT_NATIVE_ID, '同一个回答。', false)
    await new Promise(resolve => { setTimeout(resolve, 0) })
    const assistants = child.snapshotEvents().filter(event => event.type === 'assistant/message')
    expect(assistants).toHaveLength(1)
  })
})

/** Release a fake child through the provided resolver. */
function releaseChildStatic(release: ((agent: Agent) => void) | undefined): unknown {
  const child = testSession('/w', 'projected-child-race')
  release?.({ session: child } as unknown as Agent)
  return child
}
