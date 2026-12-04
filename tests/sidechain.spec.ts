/**
 * External-subagent read-only projection: Agent calls create real DSH children
 * (origin subagent, parentSession = the federated session, one-shot descriptor
 * labeled from the delegation), sidechain frames land as durable rows, the
 * settled result closes the child, and a turn that ends without settling is
 * finalized by dispose.
 */
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { DshTurnProjector } from '../src/projector.ts'
import { ClaudeMessageMapper } from '../src/providers/claude-protocol.ts'
import { ExternalSubagentProjector } from '../src/sidechain.ts'
import { testSession } from './harness.ts'

const PARENT_NATIVE_ID = 'call_00_pcRNZLkb7vgQ8p7w6yof9806'

const THREAD = '01a0cc88-53a5-78e0-b31a-cf5430f5a1c0'
const ROLLOUT_FIXTURE = [
  JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: '/w' } }),
  JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are an agent in a team of agents collaborating to complete a task.' }] } }),
  JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '顶层清单已复核，与主代理一致。' }] } }),
  JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '顶层清单已复核。' } }),
].join('\n')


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
  it('writes observed child tasks only to the projected child Session', async () => {
    const created: CreatedRequest[] = []
    const { registry, releaseChild } = fakeRegistry(sidechainContext(undefined), created)
    const parent = parentAgent()
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parent, { harness: 'claude' })
    try {
      sink.opened(PARENT_NATIVE_ID, 'subagent', AGENT_ARGS)
      sink.frame({ type: 'sidechain', parent: PARENT_NATIVE_ID, frame: { kind: 'assistant', blocks: [
        { type: 'tool-call', id: ToolCallId('create-task'), name: 'TaskCreate', arguments: '{"subject":"Child task"}' },
      ] } })
      sink.frame({ type: 'sidechain', parent: PARENT_NATIVE_ID, frame: {
        kind: 'tool-result', id: 'create-task', output: '{"task":{"id":"1","subject":"Child task"}}', isError: false,
      } })
      const child = releaseChild()
      sink.settled(PARENT_NATIVE_ID, 'Done', false)
      await vi.waitFor(() => expect(child.snapshotEvents().at(-1)?.type).toBe('turn/end'))
      expect(child.snapshotEvents().filter(event => event.type === 'todo/write').map(event => event.data.todos))
        .toEqual([[{ content: 'Child task', status: 'pending' }]])
      expect(parent.session.snapshotEvents().some(event => event.type === 'todo/write')).toBe(false)
    } finally { sink.dispose() }
  })

  it.each(['Agent', 'Task'])('publishes a Claude %s call in the DSH child catalog', async (name) => {
    const created: CreatedRequest[] = []
    const { registry, releaseChild } = fakeRegistry(sidechainContext(undefined), created)
    const parent = parentAgent()
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parent, { harness: 'claude' })
    const projector = new DshTurnProjector(parent.session, 1, 1, 'claude', 'deepseek-v4.1-flash', { sidechain: sink })
    projector.begin([createUserMessage({ content: [{ type: 'text', text: 'Review the work.' }], source: { kind: 'user' } })])
    const mapper = new ClaudeMessageMapper()
    for (const event of mapper.accept({
      type: 'assistant',
      session_id: 'claude-session',
      uuid: 'spawn-message',
      parent_tool_use_id: null,
      message: { model: 'deepseek-v4.1-flash', content: [{
        type: 'tool_use', id: PARENT_NATIVE_ID, name, input: JSON.parse(AGENT_ARGS),
      }] },
    } as never)) projector.accept(event)
    const child = releaseChild()
    await Promise.resolve()
    await Promise.resolve()
    expect(created).toHaveLength(1)
    expect(parent.session.snapshotEvents()).toContainEqual(expect.objectContaining({
      type: 'subagent/catalog',
      data: expect.objectContaining({ childId: child.header.id, label: '探查A题B题附件数据' }),
    }))
    expect(created[0]?.meta).toMatchObject({ cwd: '/w', parentSession: 'parent-x', origin: 'subagent' })
    const types = child.snapshotEvents().map(event => event.type)
    expect(types).toEqual(['turn/start', 'step/start', 'user/message', 'subagent/descriptor'])
    const descriptor = child.snapshotEvents().find(event => event.type === 'subagent/descriptor') as unknown as {
      data: { version: number; mode: string; label: string }
    }
    expect(descriptor.data).toMatchObject({ version: 3, mode: 'one-shot', label: '探查A题B题附件数据' })
  })

  it('does not treat ZCode tool names as Claude or Codex delegation', () => {
    const created: CreatedRequest[] = []
    const { registry } = fakeRegistry(sidechainContext(undefined), created)
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent(), { harness: 'zcode' })
    sink.opened(PARENT_NATIVE_ID, 'subagent', AGENT_ARGS)
    sink.opened('codex-call', 'subagent_codex_activity', JSON.stringify({
      kind: 'started', agentPath: '/worker', agentThreadId: THREAD,
    }))
    expect(created).toEqual([])
  })

  it('queues frames until creation lands, writes them, and settles with the result', async () => {
    const created: CreatedRequest[] = []
    const { registry, releaseChild } = fakeRegistry(sidechainContext(undefined), created)
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent(), { harness: 'claude' })
    sink.opened(PARENT_NATIVE_ID, 'subagent', AGENT_ARGS)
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
      'assistant/message', 'tool/call', 'tool/result', 'assistant/message', 'step/end', 'turn/end',
    ])
  })

  it('finalizes an unsettled child on dispose and ignores non-Agent calls', async () => {
    const created: CreatedRequest[] = []
    const { registry, releaseChild } = fakeRegistry(sidechainContext(undefined), created)
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent(), { harness: 'claude' })
    sink.opened('call_bash_1', 'bash', '{"command":"ls"}')
    expect(created).toHaveLength(0)
    sink.opened(PARENT_NATIVE_ID, 'subagent', AGENT_ARGS)
    const child = releaseChild()
    sink.frame({
      type: 'sidechain',
      parent: PARENT_NATIVE_ID,
      frame: { kind: 'assistant', blocks: [{ type: 'text', text: 'partial' }] },
    })
    sink.dispose()
    await new Promise(resolve => { setTimeout(resolve, 0) })
    const rows = child.snapshotEvents()
    expect(rows.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'aborted' } } })
    expect(JSON.stringify(rows)).toContain('partial')
  })

  it('skips Agent calls without a usable prompt', () => {
    const created: CreatedRequest[] = []
    const { registry } = fakeRegistry(sidechainContext(undefined), created)
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent(), { harness: 'claude' })
    sink.opened(PARENT_NATIVE_ID, 'subagent', '{}')
    sink.opened(PARENT_NATIVE_ID, 'subagent', 'not-json')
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
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent(), { harness: 'claude' })
    sink.opened(PARENT_NATIVE_ID, 'subagent', AGENT_ARGS)
    // The parent's result arrives BEFORE the registry resolves the child.
    sink.settled(PARENT_NATIVE_ID, '统计完成：约 27M。', false)
    const child = releaseChildStatic(release)
    await new Promise(resolve => { setTimeout(resolve, 0) })
    const types = child.snapshotEvents().map(event => event.type)
    expect(types).toEqual([
      'turn/start', 'step/start', 'user/message', 'subagent/descriptor',
      'assistant/message', 'step/end', 'turn/end',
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
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent(), { harness: 'claude' })
    sink.opened(PARENT_NATIVE_ID, 'subagent', AGENT_ARGS)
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

describe('Codex orchestrator children (rollout replay)', () => {
  const THREAD = '01a0cc88-53a5-78e0-b31a-cf5430f5a1c0'
  const ROLLOUT = [
    JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: '/w' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '你是通用子代理，是主代理派出去的一次性探子。' }] } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/w</cwd>' }] } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Current runtime context. superseded snapshot' }] } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_rollout_1', arguments: '{"command":["ls"]}' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_rollout_1', output: '7 dirs, 26 files' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '顶层共 33 个条目。' }] } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }),
  ].join('\n')

  it('replays the rollout thread into the child at dispose', async () => {
    const created: CreatedRequest[] = []
    let release: ((agent: Agent) => void) | undefined
    const root = await mkdtemp(join(tmpdir(), 'fh-codex-rollout-'))
    const dayDir = join(root, '2026', '09', '23')
    await mkdir(dayDir, { recursive: true })
    await writeFile(join(dayDir, `rollout-2026-09-23T12-31-21-${THREAD}.jsonl`), ROLLOUT, 'utf8')
    const registry = {
      create: async (request: CreatedRequest) => {
        created.push(request)
        const agent = await new Promise<Agent>((resolve) => { release = resolve })
        return { agent }
      },
    }
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent(), { harness: 'codex', codexSessionsRoot: root })
    sink.opened('codex-call-1', 'subagent_codex_activity', JSON.stringify({
      kind: 'started', agentPath: '/root/list_dirs', agentThreadId: THREAD,
    }))
    const child = releaseChildStatic(release)
    sink.dispose()
    await waitFor(() => child.snapshotEvents().at(-1)?.type === 'step/end')
    const rows = child.snapshotEvents().map(event => event.type)
    expect(rows).toEqual([
      'turn/start', 'step/start', 'user/message', 'subagent/descriptor',
      'user/message', 'tool/call', 'tool/result', 'assistant/message', 'step/end',
    ])
    const charter = child.snapshotEvents().filter(e => e.type === 'user/message').at(-1) as unknown as {
      data: { content: { text: string }[] }
    }
    expect(charter.data.content[0]?.text).toContain('子代理指令')
    const final = child.snapshotEvents().filter(e => e.type === 'assistant/message').at(-1) as unknown as {
      data: { message: { content: { text: string }[] } }
    }
    expect(final.data.message.content[0]?.text).toContain('顶层共 33 个条目')
  })

  it('projects a running thread while the parent turn runs, on the DSH cards, without repeating rows', { timeout: 30_000 }, async () => {
    let release: ((agent: Agent) => void) | undefined
    const root = await mkdtemp(join(tmpdir(), 'fh-codex-rollout-live-'))
    const dayDir = join(root, '2026', '09', '23')
    await mkdir(dayDir, { recursive: true })
    const file = join(dayDir, `rollout-2026-09-23T12-31-21-${THREAD}.jsonl`)
    const lines = ROLLOUT.split('\n')
    // The thread so far, ending in a half-written line.
    await writeFile(file, `${lines.slice(0, 6).join('\n')}\n{"type":"response_item","pay`, 'utf8')
    const registry = { create: async () => ({ agent: await new Promise<Agent>((resolve) => { release = resolve }) }) }
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent(), {
      harness: 'codex', codexSessionsRoot: root, rolloutPollMs: 10,
    })
    sink.opened('codex-call-1', 'subagent_codex_activity', JSON.stringify({ kind: 'started', agentPath: '/root/list_dirs', agentThreadId: THREAD }))
    const child = releaseChildStatic(release)
    await waitFor(() => child.snapshotEvents().some(event => event.type === 'tool/result'), 10_000)
    const call = child.snapshotEvents().find(event => event.type === 'tool/call') as unknown as { data: { name: string; arguments: string } }
    expect(call.data).toMatchObject({ name: 'bash', arguments: JSON.stringify({ command: 'ls' }) })
    expect(child.snapshotEvents().some(event => event.type === 'assistant/message')).toBe(false)
    // Codex appends: the half-written line completes and the rest follows.
    await writeFile(file, `${lines.slice(0, 6).join('\n')}\n${lines.slice(6).join('\n')}\n`, 'utf8')
    await waitFor(() => child.snapshotEvents().some(event => event.type === 'assistant/message'), 10_000)
    sink.dispose()
    await waitFor(() => child.snapshotEvents().at(-1)?.type === 'step/end', 10_000)
    expect(child.snapshotEvents().map(event => event.type)).toEqual([
      'turn/start', 'step/start', 'user/message', 'subagent/descriptor',
      'user/message', 'tool/call', 'tool/result', 'assistant/message', 'step/end',
    ])
  })

  it('marks a child whose rollout thread the store does not have', async () => {
    const created: CreatedRequest[] = []
    let release: ((agent: Agent) => void) | undefined
    const root = await mkdtemp(join(tmpdir(), 'fh-codex-empty-'))
    await mkdir(root, { recursive: true })
    const registry = {
      create: async (request: CreatedRequest) => {
        created.push(request)
        const agent = await new Promise<Agent>((resolve) => { release = resolve })
        return { agent }
      },
    }
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent(), { harness: 'codex', codexSessionsRoot: root })
    sink.opened('codex-call-2', 'subagent_codex_activity', JSON.stringify({
      kind: 'started', agentPath: '/root/missing', agentThreadId: 'ffffffff-0000-0000-0000-000000000000',
    }))
    const child = releaseChildStatic(release)
    sink.dispose()
    await waitFor(() => child.snapshotEvents().at(-1)?.type === 'step/end')
    const last = child.snapshotEvents().filter(e => e.type === 'assistant/message').at(-1) as unknown as {
      data: { message: { content: { text: string }[] } }
    }
    expect(last.data.message.content[0]?.text).toContain('未在 Codex 线程存储中找到线程')
  })
})

/** Poll until the probe returns true (the projection writes through real async I/O). */
async function waitFor(probe: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!probe()) {
    if (Date.now() > deadline) return
    await new Promise(resolve => { setTimeout(resolve, 20) })
  }
}

describe('deferred Codex children close at dispose', () => {
  it('replays a settled-deferred child that dispose would previously skip', async () => {
    const created: CreatedRequest[] = []
    let release: ((agent: Agent) => void) | undefined
    const root = await mkdtemp(join(tmpdir(), 'fh-codex-defer-'))
    const dayDir = join(root, '2026', '09', '23')
    await mkdir(dayDir, { recursive: true })
    await writeFile(join(dayDir, `rollout-2026-09-23T13-08-36-${THREAD}.jsonl`), ROLLOUT_FIXTURE, 'utf8')
    const registry = {
      create: async (request: CreatedRequest) => {
        created.push(request)
        const agent = await new Promise<Agent>((resolve) => { release = resolve })
        return { agent }
      },
    }
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent(), { harness: 'codex', codexSessionsRoot: root })
    sink.opened('codex-call-start', 'subagent_codex_activity', JSON.stringify({
      kind: 'started', agentPath: '/root/quick_inventory', agentThreadId: THREAD,
    }))
    const child = releaseChildStatic(release)
    // The started notification settles immediately (accepting=false, deferred).
    sink.settled('codex-call-start', '', false)
    sink.dispose()
    await waitFor(() => child.snapshotEvents().at(-1)?.type === 'step/end')
    const rows = child.snapshotEvents().map(event => event.type)
    expect(rows).toEqual([
      'turn/start', 'step/start', 'user/message', 'subagent/descriptor',
      'user/message', 'assistant/message', 'step/end',
    ])
    const charter = child.snapshotEvents().filter(e => e.type === 'user/message').at(-1) as unknown as {
      data: { content: { text: string }[] }
    }
    expect(charter.data.content[0]?.text).toContain('子代理指令')
  })
})

describe('codex settled-before-creation race', () => {
  it('still replays the rollout at dispose after settling during creation', async () => {
    const created: CreatedRequest[] = []
    let release: ((agent: Agent) => void) | undefined
    const root = await mkdtemp(join(tmpdir(), 'fh-codex-race2-'))
    const dayDir = join(root, '2026', '09', '23')
    await mkdir(dayDir, { recursive: true })
    await writeFile(join(dayDir, `rollout-2026-09-23T13-21-45-${THREAD}.jsonl`), ROLLOUT_FIXTURE, 'utf8')
    const registry = {
      create: async (request: CreatedRequest) => {
        created.push(request)
        const agent = await new Promise<Agent>((resolve) => { release = resolve })
        return { agent }
      },
    }
    const sink = new ExternalSubagentProjector(sidechainContext(registry), parentAgent(), { harness: 'codex', codexSessionsRoot: root })
    sink.opened('codex-call-race', 'subagent_codex_activity', JSON.stringify({
      kind: 'started', agentPath: '/root/folder_inventory', agentThreadId: THREAD,
    }))
    const child = releaseChildStatic(release)
    // The started notification settles while the registry create is still in
    // flight (deferral), and dispose runs at turn end afterwards.
    sink.settled('codex-call-race', '', false)
    sink.dispose()
    await waitFor(() => child.snapshotEvents().at(-1)?.type === 'step/end')
    const rows = child.snapshotEvents().map(event => event.type)
    expect(rows).toEqual([
      'turn/start', 'step/start', 'user/message', 'subagent/descriptor',
      'user/message', 'assistant/message', 'step/end',
    ])
  })
})
