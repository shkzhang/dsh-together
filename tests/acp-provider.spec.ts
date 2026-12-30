/** Replay ACP requests and replies without an installed or signed-in product. */
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubprocessHandle, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { HarnessCatalog } from '../src/catalog.ts'
import type { HarnessEvent, HarnessSteerSink, HarnessTurnRequest } from '../src/contracts.ts'
import { AcpManagedProvider, ANTIGRAVITY_ACP, COPILOT_ACP, CURSOR_ACP, GROK_ACP, KIMI_ACP, OPENCODE_ACP } from '../src/providers/acp.ts'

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
function fixture(reply: (frame: Frame, send: (frame: Frame) => void) => void, product = COPILOT_ACP, env: Record<string, string> = {}, reportChild?: SubprocessHandle, spawnTerminal?: (spec: SubprocessTerminalSpawnSpec) => Promise<never>) {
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
  const spawnReport = vi.fn((_spec: Parameters<typeof spawn>[0]) => {
    if (reportChild === undefined) throw new Error('No CLI report fixture')
    return reportChild
  })
  const get = vi.fn<(name: string) => unknown>()
  const context = { get, subprocess: { spawnTerminal, spawn: (spec: Parameters<typeof spawn>[0]) => ['--server', '--settings', 'serve', 'provider'].includes(spec.argv[1] ?? '')
    ? spawnReport(spec) : spawn(spec) } }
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
  return { child, provider, sent, events, request, spawn, spawnReport, approve, persistBinding, send, get }
}

const newSession = { sessionId: 'native-1', configOptions: [{ id: 'm', category: 'model', type: 'select' }] }
const initialize = { protocolVersion: 1, agentCapabilities: { loadSession: true } }

function update(send: (frame: Frame) => void, sessionUpdate: string, fields: Record<string, unknown>) {
  send({ method: 'session/update', params: { sessionId: 'native-1', update: { sessionUpdate, ...fields } } })
}

function kimiSession(mode = 'default', model = 'mock-a', thinking = 'on') {
  return { sessionId: 'native-1', configOptions: [
    { id: 'model', category: 'model', type: 'select', currentValue: model, options: [
      { value: 'mock-a', name: 'deepseek-v4.1-flash' }, { value: 'mock-b', name: 'deepseek-v4.1-flash' },
    ] },
    { id: 'thinking', category: 'thought_level', type: 'select', currentValue: thinking, options: [
      { value: 'off', name: 'Thinking Off' }, { value: 'on', name: 'Thinking On' },
    ] },
    { id: 'mode', category: 'mode', type: 'select', currentValue: mode, options: ['default', 'plan', 'auto', 'yolo'].map(value => ({ value })) },
  ] }
}

function directoryChild(text: string, lossy = false, exitCode = 0): SubprocessHandle {
  return {
    stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
    collected: { stdout: { readFrom: () => ({ text, nextOffset: text.length, lossy }) } },
    done: Promise.resolve({ exitCode, signal: null }), terminate: vi.fn(), waitForExit: vi.fn(async () => true),
  }
}

it('distinguishes unsupported planning from prior-turn editing before ACP launch', async () => {
  const f = fixture(() => {}, ANTIGRAVITY_ACP)
  await expect(f.provider.runTurn({ ...f.request, mode: 'plan' })).rejects.toThrowErrorMatchingInlineSnapshot(
    `[Error: Antigravity ACP does not support DSH plan mode. Choose a plan-capable Harness; the request was not executed.]`,
  )
  await expect(f.provider.runTurn({ ...f.request, replacesTurnId: 'previous' })).rejects.toThrow(/does not support editing prior native turns/)
  expect(f.spawn).not.toHaveBeenCalled()
})

describe('Kimi Code ACP', () => {
  it('matches native capabilities by exact ACP alias without switching models or retaining private settings', async () => {
    const directory = directoryChild(JSON.stringify({ providers: { fixture: { apiKey: 'private' } }, models: {
      'mock-b': { displayName: 'private', provider: 'private', model: 'private', maxContextSize: 1048576,
        supportEfforts: ['low', 'high', 'max'], defaultEffort: 'high',
        capabilities: ['always_thinking', 'thinking', 'image_in', 'video_in', 'tool_use', 'private'] },
      'mock-a': { maxContextSize: 262144, supportEfforts: ['max'], defaultEffort: 'max' },
      fixed: { capabilities: ['thinking', 'always_thinking'] },
      switchable: { capabilities: ['thinking'] },
      optional: { capabilities: ['thinking'], supportEfforts: ['low', 'high', 'high'], defaultEffort: 'invalid' },
      plain: { capabilities: ['tool_use'] },
      invalid: { maxContextSize: -10, supportEfforts: ['low', 'not an id'], defaultEffort: 'low' },
      hidden: { supportEfforts: ['low', 'high'] },
    } }))
    const env = { KIMI_CODE_HOME: join(root, 'isolated') }
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') {
        const session = kimiSession()
        const [model, ...rest] = session.configOptions
        send({ id: frame.id!, result: { ...session, configOptions: [{ ...model, options: [...model!.options,
          ...['fixed', 'switchable', 'optional', 'plain', 'invalid', 'unlisted'].map(value => ({ value }))] }, ...rest] } })
      }
    }, KIMI_ACP, env, directory)
    const rows = await f.provider.listModels()
    expect(rows.map(row => [row.id, row.reasoningEfforts?.map(level => level.id), row.defaultReasoningEffort])).toEqual([
      ['mock-a', ['off', 'on'], 'on'], ['mock-b', ['low', 'high', 'max'], 'high'], ['fixed', ['on'], 'on'],
      ['switchable', ['off', 'on'], 'on'], ['optional', ['off', 'low', 'high'], undefined],
      ['plain', undefined, undefined], ['invalid', undefined, undefined], ['unlisted', undefined, undefined],
    ])
    expect(rows[0]?.contextWindow).toBe(262144)
    expect(rows[1]).toMatchObject({ name: 'deepseek-v4.1-flash', contextWindow: 1048576,
      nativeFeatures: ['image_in', 'video_in', 'tool_use', 'always_thinking'] })
    expect(rows[6]).not.toHaveProperty('contextWindow')
    expect(JSON.stringify(rows)).not.toContain('private')
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'session/new'])
    expect(f.spawnReport).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      argv: [binaryPath, 'provider', 'list', '--json'], cwd: f.spawn.mock.calls[0]?.[0].cwd, env,
    }))
    expect(directory.waitForExit).toHaveBeenCalledOnce()
  })

  it.each(['invalid', 'lossy', 'failed'])('keeps the ACP catalog when the directory is %s', async reason => {
    const directory = directoryChild(reason === 'invalid' ? 'private malformed output' : '{"models":{"mock-b":{"supportEfforts":["high"]}}}',
      reason === 'lossy', reason === 'failed' ? 1 : 0)
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: kimiSession() })
    }, KIMI_ACP, {}, directory)
    const rows = await f.provider.listModels()
    expect(rows[0]?.defaultReasoningEffort).toBe('on')
    expect(rows[1]).toEqual({ id: 'mock-b', name: 'deepseek-v4.1-flash' })
    expect(directory.waitForExit).toHaveBeenCalledOnce()
  })

  it.each(['applied', 'wrong-model', 'missing-level', 'wrong-level'])('checks the selected alias and thinking level before the prompt: %s', async result => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: kimiSession() })
      if (frame.method === 'session/set_config_option') {
        const setting = (frame.params as { configId: string }).configId
        const session = kimiSession('default', result === 'wrong-model' ? 'mock-a' : 'mock-b')
        send({ id: frame.id!, result: { configOptions: session.configOptions.map(option => option.id !== 'thinking' ? option : {
          ...option, currentValue: setting === 'thinking' && result === 'applied' ? 'max' : 'high',
          options: (result === 'missing-level' ? ['low', 'high'] : ['low', 'high', 'max']).map(value => ({ value })),
        }) } })
      }
      if (frame.method === 'session/prompt') send({ id: frame.id!, result: { stopReason: 'end_turn' } })
    }, KIMI_ACP)
    const turn = f.provider.runTurn({ ...f.request, model: 'mock-b', effort: 'max' })
    if (result === 'applied') {
      await turn
      expect(f.sent.slice(2).map(frame => frame.method)).toEqual(['session/set_config_option', 'session/set_config_option', 'session/prompt'])
      expect(f.sent.slice(2, 4).map(frame => frame.params)).toEqual([
        { sessionId: 'native-1', configId: 'model', value: 'mock-b' }, { sessionId: 'native-1', configId: 'thinking', value: 'max' },
      ])
    } else {
      await expect(turn).rejects.toThrow(/did not (?:advertise|confirm)/u)
      expect(f.sent.some(frame => frame.method === 'session/prompt')).toBe(false)
    }
  })

  it.each([true, false])('discovers the active model’s thinking levels without a prompt (delete supported: %s)', async canDelete => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: { protocolVersion: 1, agentCapabilities: {
        sessionCapabilities: canDelete ? { delete: {} } : {},
      } } })
      if (frame.method === 'session/new') send({ id: frame.id!, result: kimiSession() })
      if (frame.method === 'session/delete') send({ id: frame.id!, result: {} })
    }, KIMI_ACP)
    expect(await f.provider.listModels()).toEqual([
      { id: 'mock-a', name: 'deepseek-v4.1-flash', defaultReasoningEffort: 'on',
        reasoningEfforts: [{ id: 'off', name: 'Thinking Off' }, { id: 'on', name: 'Thinking On' }] },
      { id: 'mock-b', name: 'deepseek-v4.1-flash' },
    ])
    expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ argv: [binaryPath, 'acp'] }))
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'session/new', ...(canDelete ? ['session/delete'] : [])])
    expect(f.sent[1]?.params).toMatchObject({ mcpServers: [] })
    if (canDelete) expect(f.sent[2]?.params).toEqual({ sessionId: 'native-1' })
  })

  it.each([true, false])('continues only the bound Kimi thread, passing the team bridge and handoff (resume: %s)', async resume => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: { protocolVersion: 1, agentCapabilities: {
        loadSession: true, sessionCapabilities: { ...(resume ? { resume: {} } : {}), delete: {} },
      } } })
      if (frame.method === 'session/resume' || frame.method === 'session/load') {
        send({ id: frame.id!, result: { configOptions: kimiSession('yolo', 'mock-b').configOptions } })
      }
      if (frame.method === 'session/set_config_option') {
        const { configId } = frame.params as { configId: string }
        send({ id: frame.id!, result: kimiSession(configId === 'mode' ? 'default' : 'yolo', 'mock-a', configId === 'model' ? 'on' : 'off') })
      }
      if (frame.method === 'session/prompt') send({ id: frame.id!, result: { stopReason: 'end_turn' } })
    }, KIMI_ACP)
    const acknowledge = vi.fn(async () => {})
    const recordAttempt = vi.fn(async () => ({ acknowledge }))
    const onInstructions = vi.fn()
    const result = await f.provider.runTurn({ ...f.request, model: 'mock-a', effort: 'off', unifiedPrompt: 'Shared rules', onInstructions,
      binding: { nativeSessionId: 'native-1', cursor: 2, updatedAt: '' },
      federatedMcp: { command: 'node', args: ['bridge.mjs'], env: { FIXTURE: 'team' } },
      structuredHandoff: { context: 'From Codex', userText: 'Continue', recordAttempt },
    })
    expect(result.binding).toMatchObject({ nativeSessionId: 'native-1', cursor: 3, model: 'mock-a' })
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', resume ? 'session/resume' : 'session/load',
      'session/set_config_option', 'session/set_config_option', 'session/set_config_option', 'session/prompt'])
    expect(f.sent[1]?.params).toEqual({ sessionId: 'native-1', cwd: root, mcpServers: [
      { name: 'dsh', command: 'node', args: ['bridge.mjs'], env: [{ name: 'FIXTURE', value: 'team' }] },
    ] })
    expect(f.sent.slice(2, 5).map(frame => frame.params)).toEqual(['model', 'thinking', 'mode'].map((configId, i) => ({
      configId, sessionId: 'native-1', value: ['mock-a', 'off', 'default'][i],
    })))
    expect(f.sent.at(-1)?.params).toEqual({ sessionId: 'native-1', prompt: ['Shared rules', 'From Codex', 'Continue'].map(text => ({ type: 'text', text })) })
    expect(onInstructions.mock.calls).toEqual([['prefix', 'Shared rules'], ['prefix', 'From Codex']])
    expect(recordAttempt).toHaveBeenCalledWith('native-1')
    expect(acknowledge).toHaveBeenCalledWith('end_turn')
    expect(f.persistBinding).not.toHaveBeenCalled()
  })

  it.each(['unknown', 'auto', 'unconfirmed', 'wrong-thread'])('withholds prompts when the Kimi session is unsafe: %s', async reason => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/load') send({ id: frame.id!, result: reason === 'unknown' ? newSession
        : reason === 'wrong-thread' ? { ...kimiSession(), sessionId: 'other' } : kimiSession('auto') })
      if (frame.method === 'session/set_config_option') send({ id: frame.id!, result: reason === 'unconfirmed' ? {} : kimiSession('auto') })
    }, KIMI_ACP)
    await expect(f.provider.runTurn({ ...f.request, binding: { nativeSessionId: 'native-1', cursor: 2, updatedAt: '' } }))
      .rejects.toThrow(reason === 'wrong-thread' ? 'different session' : 'Default approval mode')
    expect(f.sent.some(frame => frame.method === 'session/prompt' || frame.method === 'session/new')).toBe(false)
  })

  it('shows the pending JSON arguments before Kimi supplies rawInput, refuses delegation and never grants persistent access', async () => {
    const input = { path: 'example.txt', content: 'change', mode: 'overwrite' }
    const f = fixture((frame, send) => {
      const ask = (title: string, id: string, sessionId = 'native-1') => send({ id, method: 'session/request_permission', params: {
        sessionId, toolCall: { title, toolCallId: id }, options: [{ kind: 'allow_once', optionId: 'approve_once' },
          { kind: 'allow_always', optionId: 'approve_always' }, { kind: 'reject_once', optionId: 'reject' }],
      } })
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: kimiSession() })
      if (frame.method === 'session/prompt') {
        update(send, 'tool_call', { toolCallId: '0:call_1', title: 'Write', kind: 'edit', status: 'pending',
          content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(input) } }] })
        ask('Write', '0:call_1')
      }
      if (frame.id === '0:call_1') {
        update(send, 'tool_call', { toolCallId: 'swarm', title: 'AgentSwarm', status: 'pending' })
        ask('Start workers', 'swarm')
      }
      if (frame.id === 'swarm') ask('Agent', 'agent')
      if (frame.id === 'agent') ask('Write', 'foreign', 'native-2')
      if (frame.id === 'foreign') send({ id: f.sent.find(item => item.method === 'session/prompt')!.id!, result: { stopReason: 'end_turn' } })
    }, KIMI_ACP)
    f.approve.mockResolvedValue(false)
    await f.provider.runTurn({ ...f.request, allowSubagents: false })
    expect(f.approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ toolName: 'Write', arguments: input }))
    expect(f.events[0]).toMatchObject({ type: 'tool-started', name: 'write', arguments: { file_path: join(root, input.path), content: input.content } })
    for (const id of ['0:call_1', 'swarm', 'agent']) {
      expect(f.sent.find(frame => frame.id === id)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } })
    }
    expect(f.sent.find(frame => frame.id === 'foreign')?.result).toEqual({ outcome: { outcome: 'cancelled' } })
  })
})

describe('managed ACP provider', () => {
  it.each(['close', 'delete'])('waits for the Antigravity directory after session/new and releases only the probe with %s', async method => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: { ...initialize,
        agentCapabilities: { sessionCapabilities: { [method]: {} } } } })
      if (frame.method === 'session/new') {
        send({ id: frame.id!, result: newSession })
        send({ method: 'session/update', params: { sessionId: 'other', update: { sessionUpdate: 'available_commands_update', availableCommands: ['wrong'] } } })
        setTimeout(() => update(send, 'available_commands_update', { availableCommands: [{ name: 'usage', description: 'Show usage' }] }), 10)
      }
      if (frame.method === `session/${method}`) send({ id: frame.id!, result: {} })
    }, ANTIGRAVITY_ACP)
    try {
      expect(await f.provider.listCommands(root, f.request.signal)).toEqual([{ name: 'usage', description: 'Show usage' }])
      expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'session/new', `session/${method}`])
      expect(f.sent[1]?.params).toEqual({ cwd: root, mcpServers: [] })
      expect(f.sent[2]?.params).toEqual({ sessionId: 'native-1' })
      expect(f.child.waitForExit).toHaveBeenCalledOnce()
    } finally { await f.provider.dispose() }
  })

  it('cancels an outstanding directory wait on teardown without asking for a prompt', async () => {
    const started = Promise.withResolvers<void>()
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') { send({ id: frame.id!, result: newSession }); started.resolve() }
    }, ANTIGRAVITY_ACP)
    const pending = expect(f.provider.listCommands(root, f.request.signal)).rejects.toThrow('disposed')
    await started.promise
    await f.provider.dispose()
    await pending
    expect(f.child.terminate).toHaveBeenCalledOnce()
    expect(f.sent.map(frame => frame.method)).toEqual(['initialize', 'session/new'])
  })

  it.each([true, false])('rechecks a delayed directory on the first real slash before sending; available=%s', async available => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') {
        send({ id: frame.id!, result: newSession })
        setTimeout(() => update(send, 'available_commands_update', { availableCommands: available ? ['usage'] : [] }), 10)
      }
      if (frame.method === 'session/prompt') send({ id: frame.id!, result: { stopReason: 'end_turn' } })
    }, ANTIGRAVITY_ACP)
    try {
      const result = f.provider.runTurn({ ...f.request, nativeCommand: 'usage', prompt: '/usage' })
      if (available) expect((await result).binding.commands).toEqual([{ name: 'usage', description: '/usage' }])
      else await expect(result).rejects.toThrow('no longer advertises')
      expect(f.sent.filter(frame => frame.method === 'session/prompt')).toHaveLength(available ? 1 : 0)
    } finally { await f.provider.dispose() }
  })

  it('captures discovery before session/new settles and keeps the native command first on resume', async () => {
    const row = { name: 'check', description: 'Check a file', input: { hint: '<file>' } }
    const create = (availableCommands: object[]) => fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new' || frame.method === 'session/load') {
        update(send, 'available_commands_update', { availableCommands })
        send({ method: 'session/update', params: { sessionId: 'unrelated', update: { sessionUpdate: 'available_commands_update', availableCommands: [] } } })
        send({ id: frame.id!, result: newSession })
      }
      if (frame.method === 'session/prompt') send({ id: frame.id!, result: { stopReason: 'end_turn' } })
    }, GROK_ACP)
    const first = create([row]), resumed = create([row]), stale = create([])
    try {
      const { binding } = await first.provider.runTurn(first.request)
      expect(binding.commands).toEqual([{ name: 'check', description: 'Check a file', hint: '<file>' }])
      const command = { binding, prompt: '/check a b', nativeCommand: 'check', unifiedPrompt: 'Keep the rules.' }
      await resumed.provider.runTurn({ ...resumed.request, ...command })
      expect(resumed.sent.find(frame => frame.method === 'session/prompt')?.params).toMatchObject({
        prompt: [{ type: 'text', text: '/check a b' }, { type: 'text', text: 'Keep the rules.' }],
      })
      await expect(stale.provider.runTurn({ ...stale.request, ...command })).rejects.toThrow('no longer advertises')
      expect(stale.sent.some(frame => frame.method === 'session/prompt')).toBe(false)
    } finally { await Promise.all([first, resumed, stale].map(f => f.provider.dispose())) }
  })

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
    expect(f.spawnReport).not.toHaveBeenCalled()
    expect(f.child.waitForExit).toHaveBeenCalledOnce()
  })

  it.each(['missing', 'unverified', 'switched', 'same'])('requires the same verified OAuth account for automatic Grok quota: %s', async mode => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === '_x.ai/billing') send({ id: frame.id, result: { config: { creditUsagePercent: 12 } } })
    }, GROK_ACP)
    const activeOAuthKey = vi.fn().mockResolvedValueOnce(mode === 'unverified' ? undefined : 'a').mockResolvedValue(mode === 'switched' ? 'b' : 'a')
    if (mode !== 'missing') f.get.mockReturnValue({ activeOAuthKey })
    try {
      await f.provider.refreshOAuthQuota(f.request.signal)
      expect(f.get).toHaveBeenCalledWith('ccSwitchHost')
      if (mode !== 'missing') expect(activeOAuthKey).toHaveBeenCalledWith('grokbuild')
      if (mode === 'missing' || mode === 'unverified') expect(f.spawn).not.toHaveBeenCalled()
      else expect(f.sent.map(frame => frame.method)).toEqual(['initialize', '_x.ai/billing'])
      expect(await f.provider.readQuota()).toMatchObject(mode === 'same'
        ? { status: 'ready', windows: [{ usedPercent: 12 }] } : { status: 'not-loaded' })
    } finally { await f.provider.dispose() }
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
    expect(f.spawnReport).not.toHaveBeenCalled()
  })

  it('never runs the Antigravity desktop app for a version, a catalog or a turn', async () => {
    binaryPath = join(root, 'Antigravity.EXE')
    await writeFile(binaryPath, '', { mode: 0o700 })
    const f = fixture(() => {}, ANTIGRAVITY_ACP)
    Object.assign(f.child, { done: Promise.resolve({ exitCode: 0, signal: null }),
      collected: { stdout: { readFrom: () => ({ text: 'v24.22.0\n', nextOffset: 9, lossy: false }) } } })
    await expect(f.provider.inspectRuntime(true)).resolves.toMatchObject({ status: 'unavailable', executable: binaryPath })
    await expect(f.provider.listModels()).rejects.toThrow('agy.exe')
    await expect(f.provider.runTurn(f.request)).rejects.toThrow('agy.exe')
    expect(f.spawn).not.toHaveBeenCalled()
    expect(f.spawnReport).not.toHaveBeenCalled()
    await f.provider.dispose()
  })

  it.each([COPILOT_ACP, KIMI_ACP, ANTIGRAVITY_ACP, GROK_ACP, CURSOR_ACP, OPENCODE_ACP])('reports a $name launch error when the executable was removed or cannot start', async product => {
    const f = fixture(() => {}, product)
    f.spawn.mockImplementationOnce(() => { throw new Error('private launch diagnostic') })
    await expect(f.provider.listModels()).rejects.toMatchObject({ errorCode: 'acp-launch' })
    await rm(binaryPath)
    await expect(f.provider.listModels()).rejects.toMatchObject({ errorCode: 'acp-launch' })
    expect(f.spawn).toHaveBeenCalledOnce()
    await f.provider.dispose()
  })

  it.each([COPILOT_ACP, KIMI_ACP, ANTIGRAVITY_ACP, GROK_ACP, CURSOR_ACP, OPENCODE_ACP])(
    'does not verify $name from a version string and reports an incompatible ACP handshake', async product => {
      const version = fixture(() => {}, product)
      Object.assign(version.child, { done: Promise.resolve({ exitCode: 0, signal: null }),
        collected: { stdout: { readFrom: () => ({ text: 'v24.22.0\n', nextOffset: 9, lossy: false }) } } })
      await expect(version.provider.inspectRuntime(true)).resolves.toMatchObject({ status: 'resolved', version: '24.22.0' })
      await version.provider.dispose()
      const f = fixture((frame, send) => send({ id: frame.id!, result: { protocolVersion: 42 } }), product)
      await expect(f.provider.listModels()).rejects.toMatchObject({ errorCode: 'acp-initialize' })
      expect(f.sent.map(frame => frame.method)).toEqual(['initialize'])
      await f.provider.dispose()
    },
  )

  it('distinguishes Cursor directory errors from an initialization failure', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      else send({ id: frame.id!, error: { code: -32603, message: 'private diagnostic' } })
    }, CURSOR_ACP)
    await expect(f.provider.listModels()).rejects.toMatchObject({ errorCode: 'acp-models', message: expect.not.stringContaining('private') })
    await f.provider.dispose()
  })

  it.each([['initialize', 'acp-initialize'], ['session/new', 'acp-session']] as const)(
    'identifies Antigravity %s failures without exposing the native diagnostic', async (method, errorCode) => {
      const f = fixture((frame, send) => {
        if (frame.method === method) send({ id: frame.id!, error: { code: -32601, message: 'private details' } })
        else if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      }, ANTIGRAVITY_ACP)
      await expect(f.provider.listModels()).rejects.toMatchObject({ errorCode, message: expect.not.stringContaining('private details') })
      expect(f.child.waitForExit).toHaveBeenCalledOnce()
      await f.provider.dispose()
    },
  )

  it('keeps the isolated Antigravity usage report when ACP returns no models, without sending a prompt', async () => {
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
    expect(f.spawnReport).not.toHaveBeenCalled()
    await expect(f.provider.listModels()).rejects.toMatchObject({ errorCode: 'acp-models' })
    await expect(f.provider.readQuota()).resolves.toMatchObject({ status: 'ready', windows: [{ label: 'Gemini Models', usedPercent: 73, minutes: 10_080 }] })
    expect(f.spawnReport).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ argv: [binaryPath, '--settings', '{"disableSlashCommands":false}', '--print', '/usage'] }))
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
    await expect(pending).rejects.toMatchObject({ name: 'TimeoutError', errorCode: 'acp-initialize' })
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

  it.each([ANTIGRAVITY_ACP, CURSOR_ACP, GROK_ACP, KIMI_ACP])('resolves $name from the Windows Host Path as a native executable', async product => {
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
    [KIMI_ACP, '2.10.1\n', 0, '2.10.1'],
    [CURSOR_ACP, '2026.12.15-99da7c2\n', 0, '2026.12.15-99da7c2'],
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
      ...(version === undefined ? { status: 'probe-failed' } : { status: 'resolved', version }),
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

  it.each([COPILOT_ACP, KIMI_ACP, ANTIGRAVITY_ACP])('keeps the $name authentication code without exposing remote text', async product => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, error: { code: -32000, message: 'private CLI data' } })
    }, product)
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

  it.each([ANTIGRAVITY_ACP, CURSOR_ACP, GROK_ACP, COPILOT_ACP, OPENCODE_ACP, KIMI_ACP])(
    'runs $name under the workspace preset and sends native requests to DSH', async product => {
      const f = fixture((frame, send) => {
        if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
        if (frame.method === 'session/new') send({ id: frame.id!, result: product === KIMI_ACP ? kimiSession() : newSession })
        if (frame.method === 'session/prompt') {
          // ACP may send the arguments as a tool update rather than repeating them in the ask.
          update(send, 'tool_call', { toolCallId: 'edit', title: 'Edit', rawInput: { path: '../outside.txt' } })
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
        nativeCallId: 'acp:1:edit', toolName: 'Edit', arguments: { path: '../outside.txt' },
      }))
      expect(f.sent.find(frame => frame.id === 'ask')?.result).toEqual({ outcome: {
        outcome: 'selected', optionId: product === ANTIGRAVITY_ACP ? 'no' : 'yes',
      } })
    },
  )

  it('auto-allows in-workspace edits and enforces read-only and unattended workspace-write deterministically', async () => {
    const runWith = async (
      permission: HarnessTurnRequest['permission'],
      calls: readonly { readonly id: string; readonly title: string; readonly kind?: string; readonly rawInput: Record<string, unknown> }[],
      product = CURSOR_ACP,
    ) => {
      let pending = calls.length
      const f = fixture((frame, send) => {
        if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
        if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
        if (frame.method === 'session/prompt') {
          for (const call of calls) {
            update(send, 'tool_call', { toolCallId: call.id, title: call.title, ...(call.kind ? { kind: call.kind } : {}), rawInput: call.rawInput })
            send({ id: `ask:${call.id}`, method: 'session/request_permission', params: {
              sessionId: 'native-1', toolCall: { toolCallId: call.id, title: call.title },
              options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }],
            } })
          }
        }
        if (typeof frame.id === 'string' && frame.id.startsWith('ask:')) {
          pending -= 1
          if (pending === 0) send({ id: f.sent.find(item => item.method === 'session/prompt')!.id!, result: { stopReason: 'end_turn' } })
        }
      }, product)
      await expect(f.provider.runTurn({ ...f.request, permission })).resolves.toMatchObject({ status: 'completed' })
      return f
    }

    // Read-only allows in-workspace reads and directly denies writes/commands without asking.
    const ro = await runWith({ sandbox: 'read-only', network: false, approval: 'ask', autoApprove: false }, [
      { id: 'r1', title: 'Read', kind: 'read', rawInput: { path: './fixture.txt' } },
      { id: 'w1', title: 'Edit', kind: 'edit', rawInput: { path: './fixture.txt' } },
      { id: 'x1', title: 'Bash', kind: 'execute', rawInput: { command: 'rm -rf .' } },
    ])
    expect(ro.approve).not.toHaveBeenCalled()
    expect(ro.sent.find(frame => frame.id === 'ask:r1')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } })
    expect(ro.sent.find(frame => frame.id === 'ask:w1')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } })
    expect(ro.sent.find(frame => frame.id === 'ask:x1')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } })

    // Unattended workspace-write allows in-workspace edits and directly denies outside edits and commands.
    const wwNever = await runWith({ sandbox: 'workspace-write', network: false, approval: 'never', autoApprove: false }, [
      { id: 'w-in', title: 'Edit', kind: 'edit', rawInput: { path: './fixture.txt' } },
      { id: 'w-out', title: 'Edit', kind: 'edit', rawInput: { path: '../outside.txt' } },
      { id: 'cmd', title: 'Bash', kind: 'execute', rawInput: { command: 'pnpm test' } },
    ])
    expect(wwNever.approve).not.toHaveBeenCalled()
    expect(wwNever.sent.find(frame => frame.id === 'ask:w-in')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } })
    expect(wwNever.sent.find(frame => frame.id === 'ask:w-out')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } })
    expect(wwNever.sent.find(frame => frame.id === 'ask:cmd')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } })

    // Full Access bypasses Antigravity approval mode and passes --dangerously-skip-permissions.
    const agyFull = await runWith(
      { sandbox: 'danger-full-access', network: true, approval: 'never', autoApprove: false },
      [{ id: 'cmd', title: 'Bash', kind: 'execute', rawInput: { command: 'ls' } }],
      ANTIGRAVITY_ACP,
    )
    expect(agyFull.approve).not.toHaveBeenCalled()
    expect(agyFull.spawn.mock.calls[0]?.[0].argv).toContain('--dangerously-skip-permissions')
    expect(agyFull.sent.find(frame => frame.id === 'ask:cmd')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } })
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

  it.each([ANTIGRAVITY_ACP, COPILOT_ACP, OPENCODE_ACP, CURSOR_ACP, GROK_ACP, KIMI_ACP])(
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
        if (frame.method === 'session/new') send({ id: frame.id!, result: product === KIMI_ACP ? kimiSession() : newSession })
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

  it.each(['timeout', 'twice', 'human', 'cancelled', 'refusal'] as const)('handles an Antigravity permission failure in the current turn: %s', async mode => {
    const diagnostic = 'The automatic approval service timed out.'
    let prompts = 0
    let promptId: number | string = 0
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        promptId = frame.id!
        prompts++
        if (prompts === 1 || (prompts === 2 && mode === 'twice')) {
          send({ id: `req-${prompts}`, method: 'session/request_permission', params: { sessionId: 'native-1',
            toolCall: { toolCallId: 'shell', title: 'run_command', rawInput: { command: 'do-not-replay' } },
            options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }],
          } })
        } else {
          update(send, 'agent_message_chunk', { content: { type: 'text', text: 'Continuing without the command.' } })
          send({ id: promptId, result: { stopReason: 'end_turn' } })
        }
      }
      if (frame.id === `req-${prompts}`) {
        update(send, 'tool_call_update', { toolCallId: 'shell', status: 'failed', rawOutput: 'user denied permission' })
        send({ id: promptId, result: { stopReason: mode === 'cancelled' || mode === 'refusal' ? mode : 'end_turn' } })
      }
    }, ANTIGRAVITY_ACP)
    const result = await f.provider.runTurn({ ...f.request, interaction: { ...f.request.interaction, approve: async input => {
      if (mode !== 'human') input.onApprovalError?.(diagnostic)
      return false
    } } })
    expect(result.status).toBe(mode === 'cancelled' ? 'interrupted' : 'completed')
    expect(f.sent.filter(frame => frame.method === 'session/prompt').slice(1).map(frame => frame.params)).toEqual(
      mode === 'timeout' || mode === 'twice' ? [{ sessionId: 'native-1', prompt: [{ type: 'text', text: diagnostic }] }] : [])
    const calls = mode === 'twice' ? 2 : 1
    expect(f.sent.filter(frame => String(frame.id).startsWith('req-')).map(frame => frame.result)).toEqual(
      Array(calls).fill({ outcome: { outcome: 'selected', optionId: 'no' } }))
    expect(f.events.filter(event => event.type === 'tool-completed')).toMatchObject(
      Array(calls).fill({ isError: true, output: mode === 'human' ? 'user denied permission' : diagnostic }))
    if (mode === 'timeout') expect(f.events.at(-1)).toMatchObject({ type: 'assistant', phase: 'final' })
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

  it.each([COPILOT_ACP, OPENCODE_ACP, CURSOR_ACP])('$name prepares a private rules snapshot for each run and removes it after exit', async product => {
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
          : join(spec.argv[2]!, 'rules', 'dsh-together.mdc')
        const rule = readFileSync(file, 'utf8')
        expect(rule).toContain(`${customSystemPrompt}\n`)
        expect(rule).not.toContain('Verbatim request')
        if (index === 1) expect(rule).not.toContain('Shared v1')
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

  it.each(['session/new', 'session/load', 'session/resume'] as const)('Antigravity sends native _meta.antigravity systemPrompt.append and eagerMcpServers on %s without --add-dir', async method => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: method === 'session/load',
          sessionCapabilities: method === 'session/resume' ? { resume: {} } : {},
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      } })
      if (frame.method === method) send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') send({ id: frame.id!, result: { stopReason: 'end_turn' } })
    }, ANTIGRAVITY_ACP)
    const onInstructions = vi.fn()
    await f.provider.runTurn({
      ...f.request,
      onInstructions,
      ...(method === 'session/new' ? {} : { binding: { nativeSessionId: 'native-1', cursor: 0, updatedAt: 'fixture' } }),
      unifiedPrompt: 'Host instructions',
      customSystemPrompt: 'Shared rules',
      federatedMcp: { command: 'node', args: ['federated-mcp.js'], env: {} },
      remoteMcp: { command: 'node', args: ['remote-mcp.js'], env: {} },
    })
    expect(f.spawn.mock.calls[0]?.[0].argv).toEqual([binaryPath, ...ANTIGRAVITY_ACP.argv])
    expect(onInstructions.mock.calls).toEqual([['system', 'Host instructions'], ['system', 'Shared rules']])
    const sessionParams = f.sent.find(frame => frame.method === method)?.params
    expect(sessionParams).not.toHaveProperty('systemPrompt')
    expect(sessionParams).toMatchObject({
      _meta: {
        antigravity: {
          systemPrompt: { append: 'Host instructions\n\nShared rules' },
          eagerMcpServers: ['dsh', 'dsh-remote'],
        },
      },
    })
    expect(f.sent.find(frame => frame.method === 'session/prompt')?.params).toEqual({
      sessionId: 'native-1',
      prompt: [{ type: 'text', text: 'Verbatim request' }],
    })
  })

  it('Antigravity falls back to prompt prefix when _meta.antigravity.systemPrompt.append is not advertised', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: { protocolVersion: 1, agentCapabilities: {} } })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') send({ id: frame.id!, result: { stopReason: 'end_turn' } })
    }, ANTIGRAVITY_ACP)
    const onInstructions = vi.fn()
    await f.provider.runTurn({
      ...f.request,
      onInstructions,
      customSystemPrompt: 'Legacy rules',
      federatedMcp: { command: 'node', args: ['federated-mcp.js'], env: {} },
    })
    expect(onInstructions.mock.calls).toEqual([['prefix', 'Legacy rules']])
    const sessionParams = f.sent.find(frame => frame.method === 'session/new')?.params as Record<string, unknown>
    expect(sessionParams._meta).toEqual({ antigravity: { eagerMcpServers: ['dsh'] } })
    expect(f.sent.find(frame => frame.method === 'session/prompt')?.params).toEqual({
      sessionId: 'native-1',
      prompt: [{ type: 'text', text: 'Legacy rules' }, { type: 'text', text: 'Verbatim request' }],
    })
  })

  it('Antigravity unwraps dsh_tool_call proxy invocations for display, read-only permission, and user approval', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        send({
          id: 901,
          method: 'session/request_permission',
          params: {
            sessionId: 'native-1',
            toolCall: {
              toolCallId: 'proxy-ro',
              title: 'Run mcp_dsh_dsh_tool_call',
              kind: 'execute',
              rawInput: { name: 'dt_list_team_members', arguments: {}, toolSummary: 'List templates' },
            },
            options: [
              { optionId: 'allow-1', kind: 'allow_once', name: 'Allow' },
              { optionId: 'reject-1', kind: 'reject_once', name: 'Reject' },
            ],
          },
        })
        send({
          id: 902,
          method: 'session/request_permission',
          params: {
            sessionId: 'native-1',
            toolCall: {
              toolCallId: 'proxy-effect',
              title: 'Run mcp_dsh_dsh_tool_call',
              kind: 'execute',
              rawInput: { name: 'dsh_job_run', arguments: { command: 'npm test' }, toolSummary: 'Run tests' },
            },
            options: [
              { optionId: 'allow-2', kind: 'allow_once', name: 'Allow' },
              { optionId: 'reject-2', kind: 'reject_once', name: 'Reject' },
            ],
          },
        })
      }
      if (frame.id === 902) send({ id: f.sent.find(item => item.method === 'session/prompt')!.id!, result: { stopReason: 'end_turn' } })
    }, ANTIGRAVITY_ACP)
    const approve = vi.fn(async () => true)
    await f.provider.runTurn({
      ...f.request,
      permission: { sandbox: 'workspace-write', approval: 'ask', network: false, autoApprove: false },
      interaction: { ...f.request.interaction, approve },
    })
    // Read-only inner tool was auto-allowed; effectful inner tool prompted with unwrapped name and arguments.
    expect(approve).toHaveBeenCalledTimes(1)
    expect(approve.mock.calls[0]?.[0]).toMatchObject({
      toolName: 'mcp__dsh__dsh_job_run',
      arguments: { command: 'npm test' },
    })
    const started = f.events.filter(event => event.type === 'tool-started')
    expect(started).toContainEqual(expect.objectContaining({
      name: 'mcp__dsh__dt_list_team_members',
      arguments: {},
    }))
    expect(started).toContainEqual(expect.objectContaining({
      name: 'mcp__dsh__dsh_job_run',
      arguments: { command: 'npm test' },
    }))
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

  it.each([OPENCODE_ACP, KIMI_ACP])('shows $name questions in the active DSH turn and returns native values, not labels', async product => {
    const params = { mode: 'form', sessionId: 'native-1', message: 'Web Search', requestedSchema: { type: 'object', required: ['choice'], properties: {
      choice: { type: 'string', description: 'Allow OpenCode to search the web?', oneOf: [{ const: 'random', title: 'Use default provider' }, { const: 'disable', title: 'Disable web search' }] },
    } } }
    let promptId: Frame['id']
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: product === KIMI_ACP ? kimiSession() : newSession })
      if (frame.method === 'session/prompt') {
        promptId = frame.id
        send({ id: 'foreign', method: 'elicitation/create', params: { ...params, sessionId: 'other-session' } })
      }
      if (frame.id === 'foreign') send({ id: 'request-scoped', method: 'elicitation/create', params: { ...params, requestId: 123 } })
      if (frame.id === 'request-scoped') send({ id: 'form', method: 'elicitation/create', params })
      if (frame.id === 'form') send({ id: promptId!, result: { stopReason: 'end_turn' } })
    }, product)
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

  it('flushes streamed reasoning and final text when a hung prompt is aborted', async () => {
    const abort = new AbortController()
    let seenDeltas = 0
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        update(send, 'agent_thought_chunk', { content: { type: 'text', text: 'Checking final state.' } })
        update(send, 'agent_message_chunk', { content: { type: 'text', text: 'All done: ' } })
        update(send, 'agent_message_chunk', { content: { type: 'text', text: 'plugin installed.' } })
        // Simulate an upstream ACP server that streamed the full reply but never settles session/prompt.
      }
    }, ANTIGRAVITY_ACP)
    await expect(f.provider.runTurn({
      ...f.request,
      signal: abort.signal,
      emit: event => {
        f.events.push(event)
        if (event.type === 'assistant-delta' && ++seenDeltas === 3) {
          abort.abort(new Error('user stopped stuck turn'))
        }
      },
    })).rejects.toThrow('user stopped stuck turn')
    expect(f.events).toContainEqual({
      type: 'assistant',
      id: 'acp:1:0',
      phase: 'final',
      content: [
        { type: 'reasoning', text: 'Checking final state.' },
        { type: 'text', text: 'All done: plugin installed.' },
      ],
    })
  })

  it('flushes streamed text when the ACP child closes stdout unexpectedly mid-turn', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        update(send, 'agent_message_chunk', { content: { type: 'text', text: 'Partial answer before crash' } })
        queueMicrotask(() => { f.child.stdout?.end() })
      }
    }, ANTIGRAVITY_ACP)
    await expect(f.provider.runTurn(f.request)).rejects.toThrow('ACP process closed stdout')
    expect(f.events).toContainEqual({
      type: 'assistant',
      id: 'acp:1:0',
      phase: 'final',
      content: [{ type: 'text', text: 'Partial answer before crash' }],
    })
  })

  it('converts Antigravity terminal rate-limit error banners into LlmError instead of plain text', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        update(send, 'agent_message_chunk', {
          messageId: 'step-1965',
          content: { type: 'text', text: '\n⚠ 当前请求过于频繁或上游限流，请稍后重试。\n' },
        })
        send({ id: frame.id!, result: { stopReason: 'end_turn' } })
      }
    }, ANTIGRAVITY_ACP)
    let caught: unknown
    try { await f.provider.runTurn(f.request) } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(LlmError)
    expect((caught as LlmError).code).toBe('FEDERATED_HARNESS_RATE_LIMIT')
    expect((caught as LlmError).message).toBe('当前请求过于频繁或上游限流，请稍后重试。')
    expect(f.events.filter(event => event.type === 'assistant-delta' || event.type === 'assistant')).toEqual([])
  })

  it('classifies Antigravity quota error banners as FEDERATED_HARNESS_QUOTA', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        update(send, 'agent_message_chunk', {
          messageId: 'step-4',
          content: { type: 'text', text: '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 28h25m36s.\n' },
        })
        send({ id: frame.id!, result: { stopReason: 'end_turn' } })
      }
    }, ANTIGRAVITY_ACP)
    await expect(f.provider.runTurn(f.request)).rejects.toMatchObject({
      code: 'FEDERATED_HARNESS_QUOTA',
      message: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 28h25m36s.',
    })
    expect(f.events.filter(event => event.type === 'assistant')).toEqual([])
  })

  it('preserves earlier Antigravity output while converting a trailing error banner into LlmError', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        update(send, 'agent_thought_chunk', {
          messageId: 'step-10',
          content: { type: 'text', text: 'Inspecting logs.' },
        })
        update(send, 'agent_message_chunk', {
          messageId: 'step-11',
          content: { type: 'text', text: 'Working on step 1.' },
        })
        update(send, 'agent_message_chunk', {
          messageId: 'step-12',
          content: { type: 'text', text: '\n⚠ Agent execution terminated due to error.\n' },
        })
        send({ id: frame.id!, result: { stopReason: 'end_turn' } })
      }
    }, ANTIGRAVITY_ACP)
    await expect(f.provider.runTurn(f.request)).rejects.toMatchObject({
      code: 'FEDERATED_HARNESS_FAILED',
      message: 'Agent execution terminated due to error.',
    })
    expect(f.events.filter(event => event.type === 'assistant')).toEqual([{
      type: 'assistant',
      id: 'acp:1:0',
      phase: 'final',
      content: [
        { type: 'reasoning', text: 'Inspecting logs.' },
        { type: 'text', text: 'Working on step 1.' },
      ],
    }])
  })

  it('does not misclassify normal Antigravity replies containing ⚠ lines as errors', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        // Starts with the exact banner shape, but continues on the same messageId.
        update(send, 'agent_message_chunk', {
          messageId: 'step-8',
          content: { type: 'text', text: '\n⚠ 注意事项：\n' },
        })
        update(send, 'agent_message_chunk', {
          messageId: 'step-8',
          content: { type: 'text', text: '1. 请先备份配置。' },
        })
        // Mid-stream chunk on the same messageId also matching the banner shape.
        update(send, 'agent_message_chunk', {
          messageId: 'step-8',
          content: { type: 'text', text: '\n⚠ 请检查权限\n' },
        })
        send({ id: frame.id!, result: { stopReason: 'end_turn' } })
      }
    }, ANTIGRAVITY_ACP)
    await expect(f.provider.runTurn(f.request)).resolves.toMatchObject({ status: 'completed' })
    expect(f.events.filter(event => event.type === 'assistant')).toEqual([{
      type: 'assistant',
      id: 'acp:1:0',
      phase: 'final',
      content: [{ type: 'text', text: '\n⚠ 注意事项：\n1. 请先备份配置。\n⚠ 请检查权限\n' }],
    }])
  })

  it('releases a held Antigravity warning chunk as commentary if a tool call follows', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        update(send, 'agent_message_chunk', {
          messageId: 'step-5',
          content: { type: 'text', text: '\n⚠ Retrying with fallback tool\n' },
        })
        update(send, 'tool_call', { toolCallId: 'call-1', title: 'Read file', rawInput: { path: 'a.txt' }, status: 'in_progress' })
        update(send, 'tool_call_update', { toolCallId: 'call-1', status: 'completed', rawOutput: 'ok' })
        update(send, 'agent_message_chunk', {
          messageId: 'step-7',
          content: { type: 'text', text: 'Recovered.' },
        })
        send({ id: frame.id!, result: { stopReason: 'end_turn' } })
      }
    }, ANTIGRAVITY_ACP)
    await expect(f.provider.runTurn(f.request)).resolves.toMatchObject({ status: 'completed' })
    expect(f.events.filter(event => event.type === 'assistant')).toEqual([
      { type: 'assistant', id: 'acp:1:0', phase: 'commentary', content: [{ type: 'text', text: '\n⚠ Retrying with fallback tool\n' }] },
      { type: 'assistant', id: 'acp:1:1', phase: 'final', content: [{ type: 'text', text: 'Recovered.' }] },
    ])
  })

  it('does not apply Antigravity error-banner interception to other ACP products', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        update(send, 'agent_message_chunk', {
          messageId: 'step-1',
          content: { type: 'text', text: '\n⚠ 普通警告输出\n' },
        })
        send({ id: frame.id!, result: { stopReason: 'end_turn' } })
      }
    }, COPILOT_ACP)
    await expect(f.provider.runTurn(f.request)).resolves.toMatchObject({ status: 'completed' })
    expect(f.events.filter(event => event.type === 'assistant')).toEqual([{
      type: 'assistant',
      id: 'acp:1:0',
      phase: 'final',
      content: [{ type: 'text', text: '\n⚠ 普通警告输出\n' }],
    }])
  })

  it('captures Antigravity PromptResponse.usage and usage_update context window', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        update(send, 'usage_update', { used: 0, size: 1_048_576 })
        update(send, 'agent_message_chunk', { content: { type: 'text', text: 'OK' } })
        update(send, 'usage_update', {
          used: 8076,
          size: 1_048_576,
          _meta: {
            antigravity: {
              turnUsage: {
                inputTokens: 2102,
                outputTokens: 3,
                cachedReadTokens: 5971,
                cachedWriteTokens: 0,
                thoughtTokens: 0,
                totalTokens: 8076,
              },
            },
          },
        })
        send({
          id: frame.id!,
          result: {
            stopReason: 'end_turn',
            usage: {
              inputTokens: 2102,
              outputTokens: 3,
              cachedReadTokens: 5971,
              cachedWriteTokens: 0,
              thoughtTokens: 0,
              totalTokens: 8076,
            },
          },
        })
      }
    }, ANTIGRAVITY_ACP)
    await expect(f.provider.runTurn(f.request)).resolves.toMatchObject({ status: 'completed' })
    expect(f.events.filter(event => event.type === 'accounting')).toEqual([
      { type: 'accounting', contextWindow: 1_048_576 },
    ])
    expect(f.events.filter(event => event.type === 'assistant')).toEqual([{
      type: 'assistant',
      id: 'acp:1:0',
      phase: 'final',
      content: [{ type: 'text', text: 'OK' }],
      usage: {
        inputTokens: 2102,
        outputTokens: 3,
        totalTokens: 8076,
        cacheReadTokens: 5971,
      },
    }])
  })

  it('normalizes OpenCode disjoint thoughtTokens into DSH outputTokens + reasoningTokens', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        update(send, 'agent_message_chunk', { content: { type: 'text', text: 'OK2' } })
        update(send, 'usage_update', { used: 8802, size: 200_000, cost: { amount: 0, currency: 'USD' } })
        send({
          id: frame.id!,
          result: {
            stopReason: 'end_turn',
            usage: {
              inputTokens: 82,
              outputTokens: 4,
              totalTokens: 8802,
              thoughtTokens: 12,
              cachedReadTokens: 8704,
            },
          },
        })
      }
    }, OPENCODE_ACP)
    await expect(f.provider.runTurn(f.request)).resolves.toMatchObject({ status: 'completed' })
    expect(f.events.filter(event => event.type === 'accounting')).toEqual([
      { type: 'accounting', contextWindow: 200_000 },
    ])
    expect(f.events.filter(event => event.type === 'assistant')).toEqual([{
      type: 'assistant',
      id: 'acp:1:0',
      phase: 'final',
      content: [{ type: 'text', text: 'OK2' }],
      usage: {
        inputTokens: 82,
        outputTokens: 16,
        totalTokens: 8802,
        cacheReadTokens: 8704,
        reasoningTokens: 12,
      },
    }])
  })

  it('subtracts Copilot inclusive cachedReadTokens and diffs cumulative usage across steered prompts', async () => {
    let promptCalls = 0
    let steerSink: HarnessSteerSink | undefined
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        promptCalls += 1
        if (promptCalls === 1) {
          update(send, 'agent_message_chunk', { content: { type: 'text', text: 'Part 1' } })
          update(send, 'usage_update', { used: 19641, size: 922_000 })
          // Trigger steering before prompt 1 settles so prompt 2 runs on the same connection
          void steerSink?.({ text: 'Continue', images: [] })
          send({
            id: frame.id!,
            result: {
              stopReason: 'cancelled',
              usage: {
                inputTokens: 18722,
                outputTokens: 6,
                totalTokens: 18728,
                thoughtTokens: 0,
                cachedReadTokens: 8704,
                cachedWriteTokens: 0,
              },
            },
          })
        } else {
          update(send, 'agent_message_chunk', { content: { type: 'text', text: 'Part 2' } })
          send({
            id: frame.id!,
            result: {
              stopReason: 'end_turn',
              usage: {
                inputTokens: 37574,
                outputTokens: 12,
                totalTokens: 37586,
                thoughtTokens: 0,
                cachedReadTokens: 26624,
                cachedWriteTokens: 0,
              },
            },
          })
        }
      }
    }, COPILOT_ACP)
    const req: HarnessTurnRequest = { ...f.request, steering: sink => { steerSink = sink } }
    await expect(f.provider.runTurn(req)).resolves.toMatchObject({ status: 'completed' })
    const assistants = f.events.filter(event => event.type === 'assistant')
    expect(assistants).toHaveLength(2)
    // Prompt 1: 18722 inclusive input - 8704 cached = 10018 uncached
    expect(assistants[0]).toMatchObject({
      phase: 'commentary',
      usage: { inputTokens: 10018, outputTokens: 6, cacheReadTokens: 8704, totalTokens: 18728 },
    })
    // Prompt 2 delta: (37574-18722)=18852 inclusive input, (26624-8704)=17920 cached -> 932 uncached, 6 output
    expect(assistants[1]).toMatchObject({
      phase: 'final',
      usage: { inputTokens: 932, outputTokens: 6, cacheReadTokens: 17920, totalTokens: 18858 },
    })
  })

  it('falls back to Grok _meta.usage with inclusive inputTokens subtraction', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        update(send, 'agent_message_chunk', { content: { type: 'text', text: 'Done' } })
        send({
          id: frame.id!,
          result: {
            stopReason: 'end_turn',
            _meta: {
              usage: {
                inputTokens: 48210,
                outputTokens: 1893,
                cacheReadInputTokens: 41000,
              },
            },
          },
        })
      }
    }, GROK_ACP)
    await expect(f.provider.runTurn(f.request)).resolves.toMatchObject({ status: 'completed' })
    expect(f.events.filter(event => event.type === 'assistant')).toEqual([{
      type: 'assistant',
      id: 'acp:1:0',
      phase: 'final',
      content: [{ type: 'text', text: 'Done' }],
      usage: {
        inputTokens: 7210,
        outputTokens: 1893,
        cacheReadTokens: 41000,
        totalTokens: 50103,
      },
    }])
  })

  it('emits per-step Antigravity usage deltas on multi-step tool turns without double counting', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        // Step 1: full cache miss (0 cachedReadTokens) followed by a tool-only call (no prose/reasoning)
        update(send, 'usage_update', {
          used: 125_277,
          size: 1_048_576,
          _meta: {
            antigravity: {
              turnUsage: {
                inputTokens: 124_957,
                outputTokens: 320,
                cachedReadTokens: 0,
                cachedWriteTokens: 0,
                thoughtTokens: 0,
                totalTokens: 125_277,
              },
            },
          },
        })
        update(send, 'tool_call', { toolCallId: 'call-1', title: 'Read', kind: 'read', status: 'in_progress', rawInput: { path: 'a.ts' } })
        update(send, 'tool_call_update', { toolCallId: 'call-1', status: 'completed', rawOutput: 'file content' })

        // Step 2: warm cache hit with reasoning + another tool call (cumulative turnUsage)
        update(send, 'agent_thought_chunk', { content: { type: 'text', text: 'Checking next file' } })
        update(send, 'usage_update', {
          used: 130_500,
          size: 1_048_576,
          _meta: {
            antigravity: {
              turnUsage: {
                inputTokens: 129_957,
                outputTokens: 720,
                cachedReadTokens: 125_000,
                cachedWriteTokens: 0,
                thoughtTokens: 100,
                totalTokens: 255_677,
              },
            },
          },
        })
        update(send, 'tool_call', { toolCallId: 'call-2', title: 'Read', kind: 'read', status: 'in_progress', rawInput: { path: 'b.ts' } })
        update(send, 'tool_call_update', { toolCallId: 'call-2', status: 'completed', rawOutput: 'more content' })

        // Step 3: final answer with final cumulative PromptResponse.usage
        update(send, 'agent_message_chunk', { content: { type: 'text', text: 'All checked.' } })
        send({
          id: frame.id!,
          result: {
            stopReason: 'end_turn',
            usage: {
              inputTokens: 131_957,
              outputTokens: 920,
              cachedReadTokens: 255_000,
              cachedWriteTokens: 0,
              thoughtTokens: 100,
              totalTokens: 387_877,
            },
          },
        })
      }
    }, ANTIGRAVITY_ACP)
    await expect(f.provider.runTurn(f.request)).resolves.toMatchObject({ status: 'completed' })

    const toolStarts = f.events.filter(event => event.type === 'tool-started')
    expect(toolStarts).toHaveLength(2)
    // Step 1 had no prose/reasoning, so its uncached miss usage attaches to tool-started
    expect(toolStarts[0]?.usage).toEqual({
      inputTokens: 124_957,
      outputTokens: 320,
      totalTokens: 125_277,
    })
    // Step 2 had reasoning, so its delta attached to commentary assistant instead of tool-started
    expect(toolStarts[1]?.usage).toBeUndefined()

    const assistants = f.events.filter(event => event.type === 'assistant')
    expect(assistants).toHaveLength(2)
    expect(assistants[0]).toMatchObject({
      phase: 'commentary',
      usage: {
        inputTokens: 5_000,
        outputTokens: 400,
        cacheReadTokens: 125_000,
        reasoningTokens: 100,
        totalTokens: 130_400,
      },
    })
    expect(assistants[1]).toMatchObject({
      phase: 'final',
      usage: {
        inputTokens: 2_000,
        outputTokens: 200,
        cacheReadTokens: 130_000,
        totalTokens: 132_200,
      },
    })

    // Sum of all emitted step usages must match PromptResponse.usage with zero double counting
    const allUsages = [toolStarts[0]?.usage, assistants[0]?.usage, assistants[1]?.usage].filter(u => u !== undefined)
    expect(allUsages.reduce((s, u) => s + u.inputTokens, 0)).toBe(131_957)
    expect(allUsages.reduce((s, u) => s + (u.cacheReadTokens ?? 0), 0)).toBe(255_000)
    expect(allUsages.reduce((s, u) => s + u.outputTokens, 0)).toBe(920)
  })

  it('settles open interactive native tools cleanly when an ACP turn finishes with end_turn', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        update(send, 'tool_call', {
          toolCallId: 'ask-1',
          title: 'ask_question',
          kind: 'other',
          status: 'in_progress',
          rawInput: { questions: [{ question: 'Release scope?' }] },
        })
        update(send, 'agent_message_chunk', { content: { type: 'text', text: '请选择发布范围：[1] 仅发布 style-plus' } })
        // Antigravity finishes end_turn without emitting a terminal tool_call_update for ask_question.
        send({ id: frame.id!, result: { stopReason: 'end_turn' } })
      }
    }, ANTIGRAVITY_ACP)
    await expect(f.provider.runTurn(f.request)).resolves.toMatchObject({ status: 'completed' })

    const types = f.events.map(event => event.type)
    const startIdx = types.indexOf('tool-started')
    const completeIdx = types.indexOf('tool-completed')
    const finalIdx = f.events.findIndex(event => event.type === 'assistant' && event.phase === 'final')
    expect(startIdx).toBeGreaterThanOrEqual(0)
    expect(completeIdx).toBeGreaterThan(startIdx)
    expect(finalIdx).toBeGreaterThan(completeIdx)
    expect(f.events[completeIdx]).toMatchObject({ type: 'tool-completed', isError: false })
  })

  it('treats ACP tool_call_update status="cancelled" as a settled error tool result', async () => {
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/new') send({ id: frame.id!, result: newSession })
      if (frame.method === 'session/prompt') {
        update(send, 'tool_call', { toolCallId: 'c-1', title: 'bash', kind: 'execute', status: 'in_progress', rawInput: { command: 'ls' } })
        update(send, 'tool_call_update', { toolCallId: 'c-1', status: 'cancelled' })
        update(send, 'agent_message_chunk', { content: { type: 'text', text: 'Stopped.' } })
        send({ id: frame.id!, result: { stopReason: 'end_turn' } })
      }
    }, ANTIGRAVITY_ACP)
    await expect(f.provider.runTurn(f.request)).resolves.toMatchObject({ status: 'completed' })
    expect(f.events.filter(event => event.type === 'tool-completed')).toEqual([
      expect.objectContaining({ isError: true }),
    ])
  })
})
