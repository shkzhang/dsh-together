/** Replay ACP requests and replies without an installed or signed-in product. */
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubprocessHandle, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { HarnessCatalog } from '../src/catalog.ts'
import type { HarnessEvent, HarnessSteerSink, HarnessTurnRequest } from '../src/contracts.ts'
import { AcpManagedProvider, ANTIGRAVITY_ACP, COPILOT_ACP, CURSOR_ACP, GROK_ACP, OPENCODE_ACP } from '../src/providers/acp.ts'

import { beginHandoffDelivery } from '../src/handoff-delivery.ts'

let root: string
let binaryPath: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-acp-fixture-'))
  binaryPath = join(root, process.platform === 'win32' ? 'copilot.exe' : 'copilot')
  await writeFile(binaryPath, '', { mode: 0o700 })
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

type Frame = { readonly id?: number | string; readonly method?: string; readonly params?: unknown; readonly result?: unknown; readonly error?: unknown }
function fixture(reply: (frame: Frame, send: (frame: Frame) => void) => void, product = COPILOT_ACP, env: Record<string, string> = {}, quotaChild?: SubprocessHandle, spawnTerminal?: (spec: SubprocessTerminalSpawnSpec) => Promise<never>) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const sent: Frame[] = []
  const send = (frame: Frame) => { stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`) }
  let markExited!: () => void
  const exited = new Promise<void>(resolve => { markExited = resolve })
  const terminate = vi.fn(() => { markExited(); stdout.end(); stdin.end() })
  const child: SubprocessHandle = {
    stdin, stdout, stderr: undefined, control: undefined, collected: {},
    done: exited.then(() => ({ exitCode: 0, signal: null })),
    terminate, waitForExit: vi.fn(async () => { await exited; return true }),
  }
  stdin.setEncoding('utf8').on('data', (chunk: string) => {
    for (const line of chunk.trim().split('\n')) {
      const frame = JSON.parse(line) as Frame
      sent.push(frame)
      queueMicrotask(() => reply(frame, send))
    }
  })
  const spawn = vi.fn((_spec: { cwd: string; argv: readonly string[]; env: Record<string, string> }) => child)
  const spawnQuota = vi.fn((_spec: Parameters<typeof spawn>[0]) => {
    if (quotaChild === undefined) throw new Error('No quota subprocess fixture')
    return quotaChild
  })
  const context = { subprocess: { spawnTerminal, spawn: (spec: Parameters<typeof spawn>[0]) => spec.argv[1] === '--server' || spec.argv[1] === '--settings' || spec.argv[1] === 'serve'
    ? spawnQuota(spec) : spawn(spec) } }
  const provider = new AcpManagedProvider(context as never, product, {
    binaryPath, models: [], env, startupTimeoutMs: 5000, steerCancelTimeoutMs: 100, quotaWarmupMs: 0, disposeGraceMs: 50,
  })
  const events: HarnessEvent[] = []
  const approve = vi.fn(async () => true)
  const persistBinding = vi.fn(async () => {})
  const request: HarnessTurnRequest = {
    dshSessionId: 'fixture' as never, agent: {} as never, cwd: root, mode: 'default',
    permission: { sandbox: 'danger-full-access', network: true, approval: 'ask', autoApprove: false },
    signal: new AbortController().signal, prompt: 'Verbatim request', images: [], currentMessages: [],
    emit: event => events.push(event), steering: () => {}, persistBinding,
    interaction: { approve, ask: async () => ({ selected: [] }) },
  }
  return { child, provider, sent, events, request, spawn, spawnQuota, approve, persistBinding, send }
}

const newSession = { sessionId: 'native-1', configOptions: [{ id: 'm', category: 'model', type: 'select' }] }
const initialize = { protocolVersion: 1, agentCapabilities: { loadSession: true } }

function update(send: (frame: Frame) => void, sessionUpdate: string, fields: Record<string, unknown>) {
  send({ method: 'session/update', params: { sessionId: 'native-1', update: { sessionUpdate, ...fields } } })
}

describe('managed ACP provider', () => {
  it('projects only supported ACP v1 plan snapshots, including a clear', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        update(send, 'plan', { entries: [{ content: 'Inspect source', priority: 'high', status: 'in_progress' }] })
        update(send, 'plan', { entries: [{ content: 'Blocked work', priority: 'high', status: 'blocked' }] })
        update(send, 'plan', { entries: [] })
        send({ id: frame.id!, result: { stopReason: 'end_turn' } })
      }
    })
    try {
      await expect(f.provider.runTurn(f.request)).resolves.toMatchObject({ status: 'completed' })
      expect(f.events.filter(event => event.type === 'tasks')).toEqual([
        { type: 'tasks', todos: [{ content: 'Inspect source', status: 'in_progress' }] },
        { type: 'tasks', todos: [] },
      ])
    } finally { await f.provider.dispose() }
  })

  it('lists both ACP model formats before the first turn without granting permissions, sharing tools, or sending a prompt', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: 'approval', method: 'session/request_permission' })
      if (frame.id === 'approval') send({ id: 'fs', method: 'fs/read_text_file' })
      if (frame.id === 'fs') send({ id: f.sent.find(item => item.method === 'session/new')!.id!, result: {
        sessionId: 'catalog-1',
        models: { availableModels: [{ modelId: 'legacy', name: 'Legacy' }, { modelId: 'shared', name: 'Old name' }] },
        configOptions: [
          { category: 'model', options: [{ value: 'shared', name: 'Shared' }, { value: ' ', name: 'Invalid' }] },
          { category: 'model', options: [{ group: 'vendor', options: [{ value: 'grouped', description: 'Grouped choice' }] }] },
          { category: 'mode', options: [{ value: 'code' }] },
        ],
      } })
    })
    const [models, repeated] = await Promise.all([f.provider.listModels(), f.provider.listModels()])
    expect(repeated).toBe(models)
    expect(models).toEqual([
      { id: 'shared', name: 'Shared' },
      { id: 'grouped', name: 'grouped', description: 'Grouped choice' },
      { id: 'legacy', name: 'Legacy' },
    ])
    expect(f.spawn).toHaveBeenCalledTimes(1)
    const cwd = f.spawn.mock.calls[0]?.[0]?.cwd
    expect(cwd).toEqual(expect.stringContaining('dsh-acp-models-'))
    expect(f.sent.filter(frame => frame.method !== undefined).map(frame => frame.method)).toEqual(['initialize', 'session/new'])
    expect(f.sent.find(frame => frame.method === 'initialize')?.params).toMatchObject({ clientCapabilities: {} })
    expect(f.sent.find(frame => frame.method === 'session/new')?.params).toEqual({ cwd, mcpServers: [] })
    expect(f.sent.find(frame => frame.id === 'approval')?.result).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(f.sent.find(frame => frame.id === 'fs')?.error).toBeDefined()
    expect(f.persistBinding).not.toHaveBeenCalled()
    expect(f.child.terminate).toHaveBeenCalledOnce()
    expect(f.child.waitForExit).toHaveBeenCalledOnce()
    await expect(readdir(cwd!)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('lists only the Grok CLI thought levels and default declared for its current model', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: {
        sessionId: 'catalog-1', configOptions: [
          { id: 'model', category: 'model', type: 'select', currentValue: 'fixture-grok', options: [
            { value: 'fixture-grok', name: 'Grok' }, { value: 'other', name: 'Other' },
          ] },
          { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: 'high', options: [
            { value: 'high', name: 'High' }, { value: 'low', name: 'Low' },
          ] },
        ],
      } })
    }, GROK_ACP)
    expect(await f.provider.listModels()).toEqual([
      { id: 'fixture-grok', name: 'Grok', defaultReasoningEffort: 'high', reasoningEfforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
      { id: 'other', name: 'Other' },
    ])
    const quota = f.sent.find(frame => frame.method === '_x.ai/billing')
    expect(quota?.params).toEqual({})
    expect(f.child.terminate).not.toHaveBeenCalled()
    f.send({ id: quota?.id, result: { config: { creditUsagePercent: 12 } } })
    await expect(f.provider.readQuota()).resolves.toMatchObject({ status: 'ready', windows: [{ usedPercent: 12 }] })
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'session/new', '_x.ai/billing'])
    await f.provider.dispose()
    expect(f.spawn).toHaveBeenCalledTimes(1)
    expect(f.spawnQuota).not.toHaveBeenCalled()
    expect(f.child.waitForExit).toHaveBeenCalledOnce()
  })

  it('leaves Grok models usable when an older CLI does not provide the quota method', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id, result: { sessionId: 'catalog', models: { availableModels: [{ modelId: 'fixture' }] } } })
      if (frame.method === '_x.ai/billing') send({ id: frame.id, error: { code: -32601 } })
    }, GROK_ACP)
    await expect(f.provider.listModels()).resolves.toEqual([{ id: 'fixture', name: 'fixture' }])
    await expect(f.provider.readQuota()).resolves.toEqual({ status: 'unavailable' })
    await f.provider.dispose()
    expect(f.spawnQuota).not.toHaveBeenCalled()
  })

  it('collects the Antigravity built-in usage report from an isolated child without an agent prompt', async () => {
    const quotaChild: SubprocessHandle = {
      stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
      collected: { stdout: { readFrom: () => ({ text: 'Gemini Models\tWeekly Limit Remaining\t27%\t2026-12-05T04:56:18Z', nextOffset: 75, lossy: false }) } },
      done: Promise.resolve({ exitCode: 0, signal: null }), terminate: vi.fn(), waitForExit: vi.fn(async () => true),
    }
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id, result: { sessionId: 'catalog' } })
    }, ANTIGRAVITY_ACP, {}, quotaChild)
    await expect(f.provider.readQuota()).resolves.toEqual({ status: 'not-loaded' })
    expect(f.spawnQuota).not.toHaveBeenCalled()
    await f.provider.listModels()
    await expect(f.provider.readQuota()).resolves.toMatchObject({ status: 'ready', windows: [{ label: 'Gemini Models', usedPercent: 73, minutes: 10_080 }] })
    expect(f.spawnQuota).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ argv: [binaryPath, '--settings', '{"disableSlashCommands":false}', '--print', '/usage'] }))
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'session/new'])
    await f.provider.dispose()
    expect(quotaChild.waitForExit).toHaveBeenCalledOnce()
  })

  it('uses native Antigravity picker order, with Orchestrator variants and legacy slider aliases', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: {
        sessionId: 'catalog-1', models: { currentModelId: 'fixture-a-high', availableModels: [
          { modelId: 'fixture-a-high' }, { modelId: 'orchestrator-carbon' }, { modelId: 'orchestrator-neon' },
          { modelId: 'orchestrator-argon' }, { modelId: 'fixture-b-high' }, { modelId: 'fixture-b-low' }, { modelId: 'other-high' },
        ] }, configOptions: [
          { id: 'model', category: 'model', type: 'select', currentValue: 'fixture-a', options: [
            { value: 'fixture-a' }, { value: 'fixture-b' },
            { value: 'orchestrator-neon', name: 'Orchestrator (Neon)' },
            { value: 'orchestrator-carbon', name: 'Orchestrator (Carbon)' },
            { value: 'orchestrator-argon', name: 'Orchestrator (Argon)' },
          ] },
          { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [
            { value: 'high' }, { value: 'xhigh' },
          ] },
        ],
      } })
    }, ANTIGRAVITY_ACP)
    expect(await f.provider.listModels()).toEqual([
      { id: 'fixture-a', name: 'fixture-a', reasoningModelAliases: [{ id: 'fixture-a-high', effort: 'high' }], defaultReasoningEffort: 'high', reasoningEfforts: [{ id: 'high', name: 'high' }, { id: 'xhigh', name: 'xhigh' }] },
      { id: 'fixture-b', name: 'fixture-b', reasoningModelAliases: [{ id: 'fixture-b-low', effort: 'low' }, { id: 'fixture-b-high', effort: 'high' }], reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] },
      { id: 'orchestrator-neon', name: 'Orchestrator (Neon)' },
      { id: 'orchestrator-carbon', name: 'Orchestrator (Carbon)' },
      { id: 'orchestrator-argon', name: 'Orchestrator (Argon)' },
      { id: 'other-high', name: 'other-high' },
    ])
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'session/new'])
  })

  it('reads Cursor per-model reasoning without starting a session or changing its model', async () => {
    const thought = { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: 'high', options: [
      { value: 'high' }, { value: 'low' },
    ] }
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'cursor/list_available_models') send({ id: frame.id!, result: { models: [
        { value: 'fixture', name: 'Fixture', configOptions: [thought] }, { value: 'plain', name: 'Plain', configOptions: [] },
      ] } })
    }, CURSOR_ACP)
    expect(await f.provider.listModels()).toEqual([
      { id: 'fixture', name: 'Fixture', defaultReasoningEffort: 'high', reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] },
      { id: 'plain', name: 'Plain' },
    ])
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'cursor/list_available_models'])
    expect(f.sent[0]?.params).toMatchObject({ clientCapabilities: { _meta: { parameterizedModelPicker: true } } })
  })

  it('returns the Cursor catalog while its quota terminal still starts and aborts it on disposal', async () => {
    const start = vi.fn(({ signal }: SubprocessTerminalSpawnSpec): Promise<never> => new Promise((_, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
    }))
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'cursor/list_available_models') send({ id: frame.id!, result: { models: [
        { value: 'plain', name: 'Plain' },
      ] } })
    }, CURSOR_ACP, {}, undefined, start)
    await expect(f.provider.listModels()).resolves.toEqual([{ id: 'plain', name: 'Plain' }])
    const quota = f.provider.readQuota()
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    await f.provider.dispose()
    await expect(quota).resolves.toEqual({ status: 'unavailable' })
    await expect(readdir(start.mock.calls[0]![0].cwd)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'cursor/list_available_models'])
  })

  it('writes the current Cursor model effort using its advertised config ID', async () => {
    const model = { id: 'model', category: 'model', currentValue: 'auto', options: [{ value: 'auto' }, { value: 'fixture' }] }
    const thought = { id: 'native-reasoning-id', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] }
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: { sessionId: 'native-1', configOptions: [model] } })
      if (frame.method === 'session/set_config_option') send({ id: frame.id!, result: { configOptions: [{ ...model, currentValue: 'fixture' }, thought] } })
      if (frame.method === 'session/prompt') send({ id: frame.id!, result: { stopReason: 'end_turn' } })
    }, CURSOR_ACP)
    await f.provider.runTurn({ ...f.request, model: 'fixture', effort: 'low' })
    expect(f.sent.filter(frame => frame.method === 'session/set_config_option').map(frame => frame.params)).toEqual([
      { sessionId: 'native-1', configId: 'model', value: 'fixture' },
      { sessionId: 'native-1', configId: 'native-reasoning-id', value: 'low' },
    ])
  })

  it('preserves the Cursor model parameters and exposes an informational effort, not a selectable level', async () => {
    const id = 'fixture[context=256k,reasoning_effort=high,fast=true]'
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'cursor/list_available_models') send({ id: frame.id!, error: { code: -32601, message: 'Unsupported method' } })
      if (frame.method === 'session/new') send({ id: frame.id!, result: {
        sessionId: 'catalog-1', configOptions: [{ id: 'm', category: 'model', type: 'select',
          currentValue: 'default[]', options: [{ value: 'default[]', name: 'Auto' }, { value: id, name: 'Fixture' }] }],
      } })
    }, CURSOR_ACP)
    expect(await f.provider.listModels()).toEqual([
      { id: 'default[]', name: 'Auto' }, { id, name: 'Fixture', defaultReasoningEffort: 'high' },
    ])
  })

  it.each([{ model: 'fixture-b', effort: 'low' }, { model: 'fixture-b-low' }])('applies $model and its requested level before sending a prompt', async selection => {
    const modelOption = { id: 'm', category: 'model', type: 'select', currentValue: 'fixture-a', options: [
      { value: 'fixture-a' }, { value: 'fixture-b' },
    ] }
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: {
        sessionId: 'native-1', models: { availableModels: [{ modelId: 'fixture-b-low' }] }, configOptions: [modelOption],
      } })
      if (frame.method === 'session/set_config_option') send({ id: frame.id!, result: { configOptions: [
        { ...modelOption, currentValue: 'fixture-b' }, { id: 'b-thought', category: 'thought_level', type: 'select',
          currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
      ] } })
      if (frame.method === 'session/prompt') send({ id: frame.id!, result: { stopReason: 'end_turn' } })
    }, ANTIGRAVITY_ACP)
    expect(await f.provider.runTurn({ ...f.request, ...selection })).toMatchObject({ status: 'completed' })
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'session/new', 'session/set_config_option', 'session/set_config_option', 'session/prompt'])
    expect(f.sent.slice(2, 4).map(frame => frame.params)).toEqual([
      { sessionId: 'native-1', configId: 'm', value: 'fixture-b' },
      { sessionId: 'native-1', configId: 'b-thought', value: 'low' },
    ])
  })

  it('does not send a prompt if switching models removes the advertised thought level', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: { ...newSession, configOptions: [
        ...newSession.configOptions, { id: 'old-thought', category: 'thought_level', type: 'select', options: [{ value: 'high' }] },
      ] } })
      if (frame.method === 'session/set_config_option') send({ id: frame.id!, result: { configOptions: newSession.configOptions } })
    }, ANTIGRAVITY_ACP)
    await expect(f.provider.runTurn({ ...f.request, model: 'different', effort: 'high' })).rejects.toThrow('did not advertise reasoning effort high')
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'session/new', 'session/set_config_option'])
  })

  it('reuses a cold ACP catalog until refresh queries the CLI again', async () => {
    const agent = (modelId: string) => fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'cursor/list_available_models') send({ id: frame.id!, error: { code: -32601, message: 'Method not found' } })
      if (frame.method === 'session/new') send({ id: frame.id!, result: {
        sessionId: 'catalog-1', models: { availableModels: [{ modelId, name: modelId }] },
      } })
    }, CURSOR_ACP)
    const first = agent('first')
    const second = agent('second')
    first.spawn.mockReturnValueOnce(first.child).mockReturnValueOnce(second.child)
    const catalog = new HarnessCatalog()
    const query = (refresh: boolean) => catalog.models('cursor', () => first.provider.listModels(), [], { refresh })

    const initial = await query(false)
    expect(initial).toMatchObject({ source: 'native', models: [{ id: 'first' }] })
    expect(await query(false)).toBe(initial)
    expect(first.spawn).toHaveBeenCalledOnce()
    expect(await query(true)).toMatchObject({ source: 'native', models: [{ id: 'second' }] })
    expect(first.spawn).toHaveBeenCalledTimes(2)
  })

  it('terminates a CLI that does not answer the model probe within the startup timeout', async () => {
    const timeout = new AbortController()
    const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal)
    const f = fixture(frame => {
      if (frame.method === 'initialize') timeout.abort(new DOMException('Model probe timed out', 'TimeoutError'))
    })
    const pending = f.provider.listModels()
    spy.mockRestore()
    await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(f.child.terminate).toHaveBeenCalledOnce()
    await expect(readdir(f.spawn.mock.calls[0]![0].cwd)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('aborts an in-flight directory probe when the adapter is disposed', async () => {
    let markOpened!: () => void
    const opening = new Promise<void>(resolve => { markOpened = resolve })
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') markOpened()
    })
    const failure = expect(f.provider.listModels()).rejects.toThrow(/disposed/u)
    await opening
    await f.provider.dispose()
    await failure
    await expect(readdir(f.spawn.mock.calls[0]![0].cwd)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(f.provider.listModels()).rejects.toThrow(/disposed/u)
    expect(f.spawn).toHaveBeenCalledOnce()
  })

  it.each([
    [ANTIGRAVITY_ACP, ['acp']], [CURSOR_ACP, ['acp']], [GROK_ACP, ['--no-auto-update', 'agent', 'stdio']],
  ] as const)('launches $0.name locally and streams a reply', async (product, argv) => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: {
        sessionId: 'native-1', configOptions: [{ id: 'choice', category: 'model', options: [
          { group: 'fixture', options: [{ value: 'fixture-model', name: 'Fixture model' }] },
        ] }],
      } })
      if (frame.method === 'session/prompt') {
        update(send, 'agent_message_chunk', { content: { type: 'text', text: 'Fixture output' } })
        send({ id: frame.id!, result: { stopReason: 'end_turn' } })
      }
    }, product)
    expect(await f.provider.runTurn(f.request)).toMatchObject({ status: 'completed' })
    expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ argv: [binaryPath, ...argv] }))
    expect(f.events).toContainEqual(expect.objectContaining({ type: 'assistant-delta', text: 'Fixture output' }))
  })

  it.each([ANTIGRAVITY_ACP, CURSOR_ACP, GROK_ACP])('resolves $name from the Windows Host Path as a native executable', async product => {
    const { resolveHostExecutable } = await import('../src/providers/codex-launch.ts')
    const path = `C:\\Program Files\\CLIs\\${product.command}.exe`
    const host = { platform: 'win32', env: { Path: '"C:\\Program Files\\CLIs"' } } as const
    const canExecute = async (candidate: string) => candidate === path
    await expect(resolveHostExecutable(product.command, undefined, {}, host, canExecute))
      .resolves.toEqual({ source: 'path', executable: path })
  })

  it.each([
    [COPILOT_ACP, 'GitHub Copilot CLI 1.0.117.\nRun \'copilot update\' to install the latest version.', 0, '1.0.117'],
    [OPENCODE_ACP, 'opencode v2.4.1\n', 0, '2.4.1'],
    [ANTIGRAVITY_ACP, '1.5.20\n', 0, '1.5.20'],
    [COPILOT_ACP, 'GitHub Copilot CLI 1.0.117.', 1, undefined],
    [OPENCODE_ACP, 'not a version', 0, undefined],
  ] as const)('checks %j version output %j with exit code %i', async (product, text, exitCode, version) => {
    const f = fixture(() => {}, product)
    Object.assign(f.child, {
      done: Promise.resolve({ exitCode, signal: null }),
      collected: { stdout: { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) } },
    })
    await expect(f.provider.inspectRuntime(true)).resolves.toEqual({ executable: binaryPath, source: 'explicit',
      ...(version === undefined ? { status: 'probe-failed' } : { status: 'verified', version }),
    })
    expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ argv: [binaryPath, '--version'] }))
    expect(f.sent).toEqual([])
  })

  it('reads OpenCode models from configOptions even when the legacy list is empty', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: { sessionId: 'fixture',
        models: { availableModels: [] }, configOptions: [{ id: 'model', category: 'model', type: 'select',
          currentValue: 'provider/fixture', options: [{ value: 'provider/fixture', name: 'Fixture' }],
        }],
      } })
    }, OPENCODE_ACP)
    await expect(f.provider.listModels()).resolves.toEqual([expect.objectContaining({ id: 'provider/fixture', name: 'Fixture' })])
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'session/new'])
    await f.provider.dispose()
  })

  it('keeps the native authentication code from session creation without exposing remote text', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, error: { code: -32000, message: 'private CLI data' } })
    })
    await expect(f.provider.listModels()).rejects.toMatchObject({ code: -32000, message: 'ACP request failed (-32000)', authenticationRequired: true })
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'session/new'])
  })

  it('resumes an existing thread when only the ACP resume method was advertised', async () => {
    const f = fixture((frame, send) => {
      const responses = {
        initialize: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
        'session/resume': {}, 'session/prompt': { stopReason: 'end_turn' },
      }
      if (frame.method !== undefined && frame.method in responses) {
        send({ id: frame.id!, result: responses[frame.method as keyof typeof responses] })
      }
    }, ANTIGRAVITY_ACP)
    expect(await f.provider.runTurn({ ...f.request, binding: { nativeSessionId: 'native-1', cursor: 2, updatedAt: '' } }))
      .toMatchObject({ status: 'completed', binding: { nativeSessionId: 'native-1', cursor: 3 } })
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'session/resume', 'session/prompt'])
  })

  it('records the binding first, negotiates a model, bridges only one-time approval, and streams in order', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/set_config_option') send({ id: frame.id!, result: {} })
      if (frame.method === 'session/prompt') {
        expect(f.persistBinding).toHaveBeenCalledTimes(1)
        update(send, 'tool_call', { toolCallId: 't1', title: 'Fixture read', status: 'pending', rawInput: { path: 'file.txt' } })
        send({ id: 'approval', method: 'session/request_permission', params: {
          sessionId: 'native-1', toolCall: { toolCallId: 't1', title: 'Fixture read' },
          options: [{ optionId: 'all', kind: 'allow_always' }, { optionId: 'once', kind: 'allow_once' }],
        } })
      }
      if (frame.id === 'approval') {
        expect(frame.result).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
        update(send, 'tool_call_update', { toolCallId: 't1', status: 'completed', rawOutput: 'ok' })
        update(send, 'agent_message_chunk', { content: { type: 'text', text: 'Done' } })
        const prompt = f.sent.find(item => item.method === 'session/prompt')
        if (prompt?.id !== undefined) send({ id: prompt.id, result: { stopReason: 'end_turn' } })
      }
    })
    const result = await f.provider.runTurn({ ...f.request, model: 'fixture-selected' })
    expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ argv: [binaryPath, '--acp', '--stdio'] }))
    expect(f.sent.find(item => item.method === 'initialize')?.params).toMatchObject({ clientInfo: { name: 'dsh-harness-together' }, clientCapabilities: {} })
    expect(f.sent.find(item => item.method === 'session/set_config_option')?.params).toEqual({ sessionId: 'native-1', configId: 'm', value: 'fixture-selected' })
    expect(f.persistBinding).toHaveBeenCalledWith(expect.objectContaining({ cursor: 0, nativeSessionId: 'native-1' }))
    expect(f.events.map(event => event.type)).toEqual(['tool-started', 'tool-completed', 'assistant-delta', 'assistant'])
    expect(result).toMatchObject({ status: 'completed', binding: { cursor: 1, nativeSessionId: 'native-1' } })
    expect(f.child.waitForExit).toHaveBeenCalled()
  })

  it('shows a call on the DSH card its input fits once a later update supplies the input', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        update(send, 'tool_call', { toolCallId: 'r1', title: 'read', kind: 'read', status: 'pending', rawInput: {} })
        update(send, 'tool_call_update', { toolCallId: 'r1', status: 'in_progress', rawInput: { filePath: 'src/a.ts', offset: 4 } })
        update(send, 'tool_call_update', { toolCallId: 'r1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'body' } }] })
        send({ id: frame.id!, result: { stopReason: 'end_turn' } })
      }
    })
    await f.provider.runTurn(f.request)
    expect(f.events.filter(event => event.type === 'tool-started')).toEqual([
      { type: 'tool-started', id: 'acp:1:r1', name: 'read', arguments: { file_path: join(f.request.cwd, 'src/a.ts'), offset: 4 } },
    ])
    expect(f.events.filter(event => event.type === 'tool-completed')).toMatchObject([{ id: 'acp:1:r1', output: 'body', isError: false }])
  })

  it.each([ANTIGRAVITY_ACP, CURSOR_ACP, GROK_ACP, COPILOT_ACP, OPENCODE_ACP])(
    'runs $name under the workspace preset and sends native requests to DSH', async product => {
      const f = fixture((frame, send) => {
        if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
        if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
        if (frame.method === 'session/prompt') {
          // ACP may send the arguments as a tool update rather than repeating them in the ask.
          update(send, 'tool_call', { toolCallId: 'edit', title: 'Edit', rawInput: { path: './fixture.txt' } })
          send({ id: 'ask', method: 'session/request_permission', params: {
            sessionId: 'native-1', toolCall: { toolCallId: 'edit', title: 'Edit' },
            options: [{ kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }],
          } })
        }
        if (frame.id === 'ask') send({ id: f.sent.find(item => item.method === 'session/prompt')!.id!, result: { stopReason: 'end_turn' } })
      }, product)
      f.approve.mockResolvedValue(product !== ANTIGRAVITY_ACP)
      await expect(f.provider.runTurn({ ...f.request, permission: {
        sandbox: 'workspace-write', network: false, approval: 'ask', autoApprove: product === ANTIGRAVITY_ACP,
      } })).resolves.toMatchObject({ status: 'completed' })
      expect(f.approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        nativeCallId: 'acp:1:edit', toolName: 'Edit', arguments: { path: './fixture.txt' },
      }))
      expect(f.sent.find(frame => frame.id === 'ask')?.result).toEqual({ outcome: {
        outcome: 'selected', optionId: product === ANTIGRAVITY_ACP ? 'no' : 'yes',
      } })
    },
  )

  it('rejects a strict read-only preset or a preset without approval before spawning', async () => {
    const f = fixture(() => {})
    await expect(f.provider.runTurn({ ...f.request, permission: { ...f.request.permission, sandbox: 'read-only' } })).rejects.toThrow(/cannot enforce DSH read-only/u)
    await expect(f.provider.runTurn({ ...f.request, permission: { ...f.request.permission, approval: 'never' } })).rejects.toThrow(/preset that can answer native permission/u)
    expect(f.spawn).not.toHaveBeenCalled()
  })

  const antigravityMode = { id: 'native-mode', category: 'mode', type: 'select', currentValue: 'auto', options: [
    { value: 'auto' }, { value: 'default' },
  ] }

  it('switches a loaded Antigravity session to Default after model selection even under DSH Auto', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/load') send({ id: frame.id!, result: { configOptions: [...newSession.configOptions, antigravityMode] } })
      if (frame.method === 'session/set_config_option') {
        const params = frame.params as { configId: string }
        send({ id: frame.id!, result: { configOptions: params.configId === 'm' ? newSession.configOptions : [
          { ...antigravityMode, currentValue: 'default' },
        ] } })
      }
      if (frame.method === 'session/prompt') send({ id: frame.id!, result: { stopReason: 'end_turn' } })
    }, ANTIGRAVITY_ACP)
    await f.provider.runTurn({ ...f.request, model: 'fixture-selected',
      binding: { nativeSessionId: 'native-1', cursor: 3, updatedAt: new Date(0).toISOString() },
      permission: { ...f.request.permission, autoApprove: true },
    })
    expect(f.sent.map(frame => frame.method)).toEqual([
      'initialize', 'session/load', 'session/set_config_option', 'session/set_config_option', 'session/prompt',
    ])
    expect(f.sent[3]?.params).toEqual({ sessionId: 'native-1', configId: 'native-mode', value: 'default' })
  })

  it('uses the legacy Antigravity mode endpoint when only legacy modes are advertised', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: { ...newSession,
        modes: { currentModeId: 'auto', availableModes: [{ id: 'default' }, { id: 'auto' }] },
      } })
      if (frame.method === 'session/set_mode') send({ id: frame.id!, result: {} })
      if (frame.method === 'session/prompt') send({ id: frame.id!, result: { stopReason: 'end_turn' } })
    }, ANTIGRAVITY_ACP)
    await f.provider.runTurn(f.request)
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'session/new', 'session/set_mode', 'session/prompt'])
    expect(f.sent[2]?.params).toEqual({ sessionId: 'native-1', modeId: 'default' })
  })

  it('does not prompt when Antigravity reports that it stayed in native Auto', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new' || frame.method === 'session/set_config_option') send({ id: frame.id!, result: {
        ...newSession, configOptions: [antigravityMode],
      } })
    }, ANTIGRAVITY_ACP)
    await expect(f.provider.runTurn(f.request)).rejects.toThrow('did not enter its Default approval mode')
    expect(f.sent.some(frame => frame.method === 'session/prompt')).toBe(false)
    expect(f.child.terminate).toHaveBeenCalled()
  })

  it('loads the exact native thread, ignores replay, and cancels the prompt', async () => {
    const abort = new AbortController()
    const onPromptAccepted = vi.fn(async () => {})
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/load') {
        update(send, 'agent_message_chunk', { content: { type: 'text', text: 'Already shown' } })
        send({ id: frame.id!, result: {} })
      }
      if (frame.method === 'session/prompt') abort.abort(new Error('test cancel'))
    })
    await expect(f.provider.runTurn({ ...f.request, signal: abort.signal, onPromptAccepted,
      binding: { nativeSessionId: 'native-1', cursor: 4, updatedAt: '2026-11-26T00:00:00Z' },
    })).rejects.toThrow('test cancel')
    expect(f.sent.map(item => item.method)).toEqual(['initialize', 'session/load', 'session/prompt', 'session/cancel'])
    expect(f.events).toEqual([])
    expect(onPromptAccepted).not.toHaveBeenCalled()
    expect(f.child.terminate).toHaveBeenCalled()
  })

  it.each([
    ['new', 'text'], ['new', 'tool'], ['new', 'permission'],
    ['resumed', 'text'], ['resumed', 'tool'], ['resumed', 'permission'],
  ] as const)('confirms a %s prompt on native %s activity before projecting an interrupted turn', async (thread, activity) => {
    const abort = new AbortController()
    const order: string[] = []
    const onPromptAccepted = vi.fn(async () => { order.push('accepted') })
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id, result: newSession })
      if (frame.method === 'session/load') {
        update(send, 'agent_message_chunk', { content: { type: 'text', text: 'Load replay' } })
        send({ id: frame.id, result: {} })
      }
      if (frame.method !== 'session/prompt') return
      if (activity === 'text') update(send, 'agent_message_chunk', { content: { type: 'text', text: 'Working' } })
      if (activity === 'tool') update(send, 'tool_call', { toolCallId: 'read', title: 'Read', kind: 'read', rawInput: { path: 'file' } })
      if (activity === 'permission') send({ id: 'approval', method: 'session/request_permission', params: {
        sessionId: 'native-1', options: [{ optionId: 'allow', kind: 'allow_once' }],
        toolCall: { toolCallId: 'read', title: 'Read', kind: 'read', rawInput: { path: 'file' } },
      } })
    })
    await expect(f.provider.runTurn({
      ...f.request, signal: abort.signal, onPromptAccepted,
      ...(thread === 'new' ? {} : { binding: { nativeSessionId: 'native-1', cursor: 4, updatedAt: 'time' } }),
      emit: event => {
        f.events.push(event)
        order.push('event')
        abort.abort(new Error('cancel after native activity'))
      },
    })).rejects.toThrow('cancel after native activity')
    expect(order[0]).toBe('accepted')
    expect(onPromptAccepted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      nativeSessionId: 'native-1', cursor: thread === 'new' ? 1 : 5,
    }))
    expect(f.child.terminate).toHaveBeenCalledOnce()
    expect(f.child.waitForExit).toHaveBeenCalledOnce()
  })

  it('confirms a cancelled prompt response even when no text was streamed', async () => {
    const onPromptAccepted = vi.fn(async () => {})
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id, result: newSession })
      if (frame.method === 'session/prompt') send({ id: frame.id, result: { stopReason: 'cancelled' } })
    })
    await expect(f.provider.runTurn({ ...f.request, onPromptAccepted })).resolves.toMatchObject({ status: 'interrupted' })
    expect(onPromptAccepted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ nativeSessionId: 'native-1', cursor: 1 }))
  })

  it('waits for an in-flight acceptance write when the prompt is aborted', async () => {
    const abort = new AbortController()
    const writing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const onPromptAccepted = vi.fn(async () => { writing.resolve(); await release.promise })
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id, result: newSession })
      if (frame.method === 'session/prompt') update(send, 'agent_message_chunk', { content: { type: 'text', text: 'Working' } })
    })
    const run = f.provider.runTurn({ ...f.request, signal: abort.signal, onPromptAccepted })
    const outcome = run.then(() => 'completed', () => 'failed')
    try {
      await writing.promise
      expect(f.events).toEqual([])
      abort.abort(new Error('abort during persistence'))
      const beforeRelease = await Promise.race([outcome, new Promise<string>(resolve => setImmediate(() => resolve('pending')))])
      expect(beforeRelease).toBe('pending')
    } finally {
      release.resolve()
      await outcome
    }
    await expect(run).rejects.toThrow('abort during persistence')
    expect(onPromptAccepted).toHaveBeenCalledOnce()
    expect(f.child.terminate).toHaveBeenCalledOnce()
    expect(f.child.waitForExit).toHaveBeenCalledOnce()
  })

  it('fails without projecting native output when acceptance cannot be persisted', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id, result: newSession })
      if (frame.method === 'session/prompt') update(send, 'agent_message_chunk', { content: { type: 'text', text: 'Working' } })
    })
    const onPromptAccepted = vi.fn(async () => { throw new Error('acceptance write failed') })
    await expect(f.provider.runTurn({ ...f.request, onPromptAccepted })).rejects.toThrow('acceptance write failed')
    expect(f.events).toEqual([])
    expect(onPromptAccepted).toHaveBeenCalledOnce()
    expect(f.child.terminate).toHaveBeenCalledOnce()
    expect(f.child.waitForExit).toHaveBeenCalledOnce()
  })

  it.each([ANTIGRAVITY_ACP, COPILOT_ACP, OPENCODE_ACP, CURSOR_ACP, GROK_ACP])(
    '$name sends interjections only after the active prompt settles and keeps the native session',
    async product => {
      const started = Promise.withResolvers<Frame>()
      const cancelling = Promise.withResolvers<void>()
      const onMessage = vi.fn()
      let prompts = 0
      let steer: HarnessSteerSink | undefined
      const f = fixture((frame, send) => {
        if (frame.method === 'initialize') send({ id: frame.id!, result: {
          ...initialize, agentCapabilities: { ...initialize.agentCapabilities, promptCapabilities: { image: true } },
        } })
        if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
        if (frame.method === 'session/cancel') cancelling.resolve()
        if (frame.method !== 'session/prompt') return
        if (++prompts === 1) {
          update(send, 'tool_call', { toolCallId: 'tool-1', status: 'pending' })
          started.resolve(frame)
        } else {
          update(send, 'tool_call', { toolCallId: 'tool-1', status: 'completed' })
          update(send, 'agent_message_chunk', { content: { type: 'text', text: 'Followed the interjection' } })
          send({ id: frame.id!, result: { stopReason: 'end_turn' } })
        }
      }, product)
      const run = f.provider.runTurn({ ...f.request, onMessage, steering: sink => { steer = sink } })
      const first = await started.promise
      const image = { data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' as const }
      expect(steer).toBeTypeOf('function')
      const firstDelivery = vi.fn()
      const deliveries = Promise.all([
        steer!({ text: 'Change direction', images: [image] }).then(firstDelivery),
        steer!({ text: 'Keep this detail', images: [] }),
      ])
      await cancelling.promise
      expect(firstDelivery).not.toHaveBeenCalled()
      expect(f.sent.filter(frame => frame.method === 'session/prompt')).toEqual([first])
      // Natural completion can win the cancellation race; the queued input still goes next.
      f.send({ id: first.id!, result: { stopReason: product.id === 'cursor' ? 'end_turn' : 'cancelled' } })
      const [result] = await Promise.all([run, deliveries])
      expect(result).toMatchObject({ binding: { nativeSessionId: 'native-1', cursor: 1 }, status: 'completed' })
      expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'session/new', 'session/prompt', 'session/cancel', 'session/prompt'])
      expect(f.sent.at(-1)?.params).toEqual({ sessionId: 'native-1', prompt: [
        { type: 'text', text: 'Change direction' }, { type: 'text', text: 'Keep this detail' },
        { type: 'image', data: 'AQID', mimeType: 'image/png' },
      ] })
      expect(onMessage.mock.calls).toEqual([[['Verbatim request'], []], [['Change direction', 'Keep this detail'], [image]]])
      expect(f.events.filter(event => event.type === 'tool-completed')).toMatchObject([
        { id: 'acp:1:tool-1', isError: true }, { id: 'acp:1:redirect-1:tool-1', isError: false },
      ])
      expect(f.events.at(-1)).toMatchObject({ type: 'assistant', phase: 'final', content: [{ text: 'Followed the interjection' }] })
      expect(f.spawn).toHaveBeenCalledOnce()
    },
  )

  it('cancels approval for the stopped ACP prompt before sending the interjection', async () => {
    const approval = Promise.withResolvers<void>()
    let steer: HarnessSteerSink | undefined
    let first: Frame | undefined
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        if (first !== undefined) { send({ id: frame.id!, result: { stopReason: 'end_turn' } }); return }
        first = frame
        send({ id: 'approval', method: 'session/request_permission', params: {
          sessionId: 'native-1', toolCall: { toolCallId: 'tool-1' }, options: [{ kind: 'allow_once', optionId: 'yes' }],
        } })
      }
      if (frame.id === 'approval') send({ id: first!.id!, result: { stopReason: 'cancelled' } })
    }, ANTIGRAVITY_ACP)
    const run = f.provider.runTurn({ ...f.request, steering: sink => { steer = sink },
      interaction: { ...f.request.interaction, approve: ({ signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        approval.resolve()
      }) },
    })
    await approval.promise
    await Promise.all([run, steer!({ text: 'Do not run this', images: [] })])
    expect(f.sent.find(frame => frame.id === 'approval')?.result).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(f.sent.map(frame => frame.method ?? frame.id)).toEqual([
      'initialize', 'session/new', 'session/prompt', 'session/cancel', 'approval', 'session/prompt',
    ])
  })

  it('leaves the interjection undelivered and terminates the ACP child if cancellation never settles', async () => {
    const started = Promise.withResolvers<void>()
    let steer: HarnessSteerSink | undefined
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') started.resolve()
    }, ANTIGRAVITY_ACP)
    const run = expect(f.provider.runTurn({ ...f.request, steering: sink => { steer = sink } }))
      .rejects.toThrow('the interjection was not sent')
    await started.promise
    await Promise.all([run, expect(steer!({ text: 'Undelivered', images: [] })).rejects.toThrow('before the interjection could be sent')])
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'session/new', 'session/prompt', 'session/cancel'])
    expect(f.child.waitForExit).toHaveBeenCalledOnce()
  })

  it('launches OpenCode over stdio and records delivery before sending the handoff and user blocks separately from native rules', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') send({ id: frame.id!, result: { stopReason: 'end_turn' } })
    }, OPENCODE_ACP)
    const path = join(root, 'delivery', 'opencode-2-0.json')
    const recordAttempt = async (nativeSessionId: string) => {
      const receipt = await beginHandoffDelivery({ directory: root, harness: 'opencode', turn: 2, sequence: 0, nativeSessionId, transcriptDigest: 'digest' })
      expect(f.persistBinding).toHaveBeenCalledTimes(1)
      expect(f.sent.some(frame => frame.method === 'session/prompt')).toBe(false)
      expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ status: 'unconfirmed', nativeSessionId: 'native-1' })
      return receipt
    }
    await f.provider.runTurn({ ...f.request, unifiedPrompt: 'Rules', customSystemPrompt: 'Extra', prompt: 'Legacy merged text',
      structuredHandoff: { context: 'Previous work', userText: 'Verbatim request', recordAttempt },
    })
    expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ argv: [binaryPath, 'acp'] }))
    expect(f.sent.find(frame => frame.method === 'session/prompt')?.params).toEqual({ sessionId: 'native-1',
      prompt: ['Previous work', 'Verbatim request'].map(text => ({ type: 'text', text })),
    })
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ status: 'acknowledged', stopReason: 'end_turn' })
  })

  it('cancels an always-only permission and preserves explicit one-time denial', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      const requestPermission = (id: string, options: { kind: string; optionId: string }[]) => send({
        id, method: 'session/request_permission', params: { sessionId: 'native-1', toolCall: { toolCallId: id }, options },
      })
      if (frame.method === 'session/prompt') requestPermission('always', [{ kind: 'allow_always', optionId: 'a' }])
      if (frame.id === 'always') requestPermission('once', [{ kind: 'allow_once', optionId: 'a' }, { kind: 'reject_once', optionId: 'r' }])
      if (frame.id === 'once') send({ id: f.sent.find(item => item.method === 'session/prompt')!.id!, result: { stopReason: 'end_turn' } })
    })
    f.approve.mockResolvedValue(false)
    await f.provider.runTurn(f.request)
    expect(f.approve).toHaveBeenCalledTimes(1)
    expect(f.sent.find(frame => frame.id === 'always')?.result).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(f.sent.find(frame => frame.id === 'once')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'r' } })
  })

  it('refuses a member\'s subagent launch without asking and still bridges its other approvals', async () => {
    const options = [{ kind: 'allow_once', optionId: 'a' }, { kind: 'reject_once', optionId: 'r' }]
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') send({ id: 'task', method: 'session/request_permission', params: { sessionId: 'native-1', options,
        toolCall: { toolCallId: 'task', title: 'task', kind: 'think', rawInput: { description: 'Scan', prompt: 'List docs', subagent_type: 'general' } } } })
      if (frame.id === 'task') send({ id: 'read', method: 'session/request_permission', params: { sessionId: 'native-1', options,
        toolCall: { toolCallId: 'read', title: 'read', kind: 'read', rawInput: { filePath: '/w/a.ts' } } } })
      if (frame.id === 'read') send({ id: f.sent.find(item => item.method === 'session/prompt')!.id!, result: { stopReason: 'end_turn' } })
    })
    await f.provider.runTurn({ ...f.request, allowSubagents: false })
    expect(f.sent.find(frame => frame.id === 'task')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'r' } })
    expect(f.sent.find(frame => frame.id === 'read')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'a' } })
    expect(f.approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ nativeCallId: 'acp:1:read' }))
    expect(f.events.filter(event => event.type === 'tool-started').map(event => event.type === 'tool-started' && event.name))
      .toEqual(['subagent_task', 'read'])
  })

  it('leaves a disconnected handoff unconfirmed and does not overwrite its receipt or send it twice', async () => {
    const sessionFixture = (frame: Frame, send: (frame: Frame) => void) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/load') send({ id: frame.id!, result: {} })
    }
    const first = fixture((frame, send) => {
      sessionFixture(frame, send)
      if (frame.method === 'session/prompt') first.child.terminate()
    })
    const second = fixture(sessionFixture)
    const structuredHandoff = { context: 'Earlier context', userText: 'Request',
      recordAttempt: (nativeSessionId: string) => beginHandoffDelivery({ directory: root, harness: 'copilot', turn: 7, sequence: 0, nativeSessionId, transcriptDigest: 'digest' }),
    }
    await expect(first.provider.runTurn({ ...first.request, structuredHandoff })).rejects.toThrow(/ACP process/u)
    const path = join(root, 'delivery', 'copilot-7-0.json')
    const before = await readFile(path, 'utf8')
    expect(JSON.parse(before)).toMatchObject({ status: 'unconfirmed' })
    await expect(second.provider.runTurn({ ...second.request, structuredHandoff,
      binding: { nativeSessionId: 'native-1', cursor: 0, updatedAt: 'fixture-time' },
    })).rejects.toThrow('its prompt was not resent')
    expect(second.sent.map(frame => frame.method)).toEqual(['initialize', 'session/load'])
    expect(second.persistBinding).not.toHaveBeenCalled()
    expect(await readFile(path, 'utf8')).toBe(before)
  })

  it.each(['session/new', 'session/load', 'session/resume'] as const)('appends instructions at %s without adding them to the user prompt', async method => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: { protocolVersion: 1,
        agentCapabilities: { loadSession: method === 'session/load', sessionCapabilities: { resume: {}, systemPrompt: {} } },
      } })
      if (frame.method === method) send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') send({ id: frame.id!, result: { stopReason: 'end_turn' } })
    }, GROK_ACP)
    const onInstructions = vi.fn()
    await f.provider.runTurn({ ...f.request, onInstructions,
      ...(method === 'session/new' ? {} : { binding: { nativeSessionId: 'native-1', cursor: 0, updatedAt: 'fixture' } }),
      unifiedPrompt: 'Host instructions', customSystemPrompt: 'Shared instructions\n\nHarness instructions',
    })
    expect(onInstructions.mock.calls).toEqual([
      ['system', 'Host instructions'], ['system', 'Shared instructions\n\nHarness instructions'],
    ])
    expect(f.sent.find(frame => frame.method === method)?.params).toMatchObject({ systemPrompt: { mode: 'append', content: [
      { type: 'text', text: 'Host instructions' }, { type: 'text', text: 'Shared instructions\n\nHarness instructions' },
    ] } })
    expect(f.sent.find(frame => frame.method === 'session/prompt')?.params).toEqual({ sessionId: 'native-1', prompt: [
      { type: 'text', text: 'Verbatim request' },
    ] })
  })

  it.each([{ capability: null, prompt: 'Shared rules' }, { capability: {}, prompt: '  ' }])('omits unnegotiated or empty system prompts', async ({ capability, prompt }) => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: { protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { systemPrompt: capability } },
      } })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') send({ id: frame.id!, result: { stopReason: 'end_turn' } })
    }, GROK_ACP)
    const onInstructions = vi.fn()
    await f.provider.runTurn({ ...f.request, customSystemPrompt: prompt, onInstructions })
    expect(onInstructions.mock.calls).toEqual(prompt.trim() === '' ? [] : [['prefix', prompt]])
    expect(f.sent.find(frame => frame.method === 'session/new')?.params).not.toHaveProperty('systemPrompt')
    expect(f.sent.find(frame => frame.method === 'session/prompt')?.params).toEqual({ sessionId: 'native-1', prompt:
      [...(prompt.trim() === '' ? [] : [prompt]), 'Verbatim request'].map(text => ({ type: 'text', text })),
    })
  })

  it.each([COPILOT_ACP, OPENCODE_ACP, CURSOR_ACP, ANTIGRAVITY_ACP])('$name prepares a private rules snapshot for each run and removes it after exit', async product => {
    const replies = (frame: Frame, send: (frame: Frame) => void) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: {
        protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { systemPrompt: {} } },
      } })
      if (frame.method === 'session/new' || frame.method === 'session/load') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') send({ id: frame.id!, result: { stopReason: 'end_turn' } })
    }
    const projectRules = join(root, 'AGENTS.md')
    await writeFile(projectRules, 'Existing project rules\n', 'utf8')
    const ruleFiles: string[] = []
    const binding = { nativeSessionId: 'native-1', cursor: 1, updatedAt: 'fixture' }
    for (const [index, customSystemPrompt] of ['Shared v1\n\nSpecific v1', 'Specific v2', ''].entries()) {
      const f = fixture(replies, product, { COPILOT_CUSTOM_INSTRUCTIONS_DIRS: '/external/user-rules' })
      f.spawn.mockImplementation(spec => {
        expect(spec.cwd).toBe(root)
        if (index === 2) {
          expect(spec.argv).toEqual([binaryPath, ...product.argv])
          expect(spec.env).toEqual({ COPILOT_CUSTOM_INSTRUCTIONS_DIRS: '/external/user-rules' })
          return f.child
        }
        const file = product.id === 'copilot' ? (() => {
          expect(spec.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS).toMatch(/^\/external\/user-rules,/u)
          return join(spec.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS!.split(',').at(-1)!, 'dsh-together.instructions.md')
        })() : product.id === 'opencode'
          ? JSON.parse(spec.env.OPENCODE_CONFIG_CONTENT!).instructions[0] as string
          : product.id === 'antigravity' ? join(spec.argv.at(-1)!, 'AGENTS.md')
            : join(spec.argv[2]!, 'rules', 'dsh-together.mdc')
        const rule = readFileSync(file, 'utf8')
        expect(rule).toContain(`${customSystemPrompt}\n`)
        expect(rule).not.toContain('Verbatim request')
        if (index === 1) expect(rule).not.toContain('Shared v1')
        if (product.id === 'antigravity') {
          expect(spec.argv).toEqual([binaryPath, ...product.argv, '--add-dir', spec.argv.at(-1)])
        }
        if (product.id === 'cursor') {
          expect(spec.argv).toEqual([binaryPath, '--plugin-dir', spec.argv[2], ...product.argv])
          expect(rule).toContain('alwaysApply: true')
          expect(JSON.parse(readFileSync(join(spec.argv[2]!, '.cursor-plugin', 'plugin.json'), 'utf8'))).toHaveProperty('name')
        }
        ruleFiles.push(file)
        f.child.waitForExit = async () => {
          expect(existsSync(file)).toBe(true)
          return true
        }
        return f.child
      })
      const onInstructions = vi.fn()
      await f.provider.runTurn({ ...f.request, customSystemPrompt, onInstructions, ...(index > 0 ? { binding } : {}) })
      if (customSystemPrompt === '') expect(onInstructions).not.toHaveBeenCalled()
      else expect(onInstructions.mock.calls).toEqual([['rules', `${customSystemPrompt}\n`]])
      expect(f.sent.find(frame => frame.method === (index === 0 ? 'session/new' : 'session/load'))?.params).not.toHaveProperty('systemPrompt')
      expect(f.sent.find(frame => frame.method === 'session/prompt')?.params).toEqual({ sessionId: 'native-1', prompt: [
        { type: 'text', text: 'Verbatim request' },
      ] })
      if (index < 2) expect(existsSync(ruleFiles[index]!)).toBe(false)
    }
    expect(new Set(ruleFiles).size).toBe(2)
    expect(await readFile(projectRules, 'utf8')).toBe('Existing project rules\n')
    expect((await readdir(root)).sort()).toEqual(['AGENTS.md', binaryPath.split(/[/\\]/u).at(-1)].sort())
  })

  it('removes the private rules snapshot when the subprocess cannot start', async () => {
    const f = fixture(() => {}, CURSOR_ACP)
    let file: string | undefined
    f.spawn.mockImplementation(spec => {
      file = join(spec.argv[2]!, 'rules', 'dsh-together.mdc')
      expect(existsSync(file)).toBe(true)
      throw new Error('fixture spawn failed')
    })
    await expect(f.provider.runTurn({ ...f.request, customSystemPrompt: 'Rules' })).rejects.toThrow('fixture spawn failed')
    expect(file).toBeDefined()
    expect(existsSync(file!)).toBe(false)
  })

  it.each([GROK_ACP, OPENCODE_ACP])('$name keeps the prompt context when no safe native rules route is available', async product => {
    const env = { OPENCODE_CONFIG: 'user.jsonc', OPENCODE_CONFIG_CONTENT: '{ /* existing */ }' }
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') send({ id: frame.id!, result: { stopReason: 'end_turn' } })
    }, product, env)
    const onInstructions = vi.fn()
    const onMessage = vi.fn()
    await f.provider.runTurn({ ...f.request, unifiedPrompt: 'Host rules', customSystemPrompt: 'Shared\n\nSpecific', onInstructions, onMessage })
    expect(onMessage).toHaveBeenCalledExactlyOnceWith(['Host rules', 'Shared\n\nSpecific', 'Verbatim request'], [])
    expect(onInstructions.mock.calls).toEqual([['prefix', 'Host rules'], ['prefix', 'Shared\n\nSpecific']])
    expect(f.spawn.mock.calls[0]?.[0]).toMatchObject({ argv: [binaryPath, ...product.argv], env })
    expect(f.sent.find(frame => frame.method === 'session/prompt')?.params).toEqual({ sessionId: 'native-1', prompt:
      ['Host rules', 'Shared\n\nSpecific', 'Verbatim request'].map(text => ({ type: 'text', text })),
    })
  })

  it('shows OpenCode questions in the active DSH turn and returns native values, not labels', async () => {
    const params = { mode: 'form', sessionId: 'native-1', message: 'Web Search', requestedSchema: { type: 'object', required: ['choice'], properties: {
      choice: { type: 'string', description: 'Allow OpenCode to search the web?', oneOf: [{ const: 'random', title: 'Use default provider' }, { const: 'disable', title: 'Disable web search' }] },
    } } }
    let promptId: Frame['id']
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        promptId = frame.id
        send({ id: 'foreign', method: 'elicitation/create', params: { ...params, sessionId: 'other-session' } })
      }
      if (frame.id === 'foreign') send({ id: 'request-scoped', method: 'elicitation/create', params: { ...params, requestId: 123 } })
      if (frame.id === 'request-scoped') send({ id: 'form', method: 'elicitation/create', params })
      if (frame.id === 'form') send({ id: promptId!, result: { stopReason: 'end_turn' } })
    }, OPENCODE_ACP)
    const ask = vi.fn(async () => ({ selected: ['Use default provider'] }))
    await f.provider.runTurn({ ...f.request, interaction: { ...f.request.interaction, ask } })
    expect(f.sent[0]?.params).toMatchObject({ clientCapabilities: { elicitation: { form: {} } } })
    expect(ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ question: 'Allow OpenCode to search the web?', detail: 'Web Search' }))
    expect(f.approve).not.toHaveBeenCalled()
    expect(f.sent.find(frame => frame.id === 'foreign')?.result).toEqual({ action: 'cancel' })
    expect(f.sent.find(frame => frame.id === 'request-scoped')?.result).toEqual({ action: 'cancel' })
    expect(f.sent.find(frame => frame.id === 'form')?.result).toEqual({ action: 'accept', content: { choice: 'random' } })
  })

  it('does not silently open a new thread when resume is not advertised', async () => {
    const f = fixture((frame, send) => { if (frame.method === 'initialize') send({ id: frame.id!, result: { protocolVersion: 1 } }) })
    await expect(f.provider.runTurn({ ...f.request,
      binding: { nativeSessionId: 'native-1', cursor: 4, updatedAt: '2026-11-26T00:00:00Z' },
    })).rejects.toThrow('existing thread was not replaced')
    expect(f.sent.map(item => item.method)).toEqual(['initialize'])
  })
})
