/** Replay ACP requests and replies without an installed or signed-in product. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type { HarnessEvent, HarnessTurnRequest } from '../src/contracts.ts'
import { AcpManagedProvider, COPILOT_ACP, OPENCODE_ACP } from '../src/providers/acp.ts'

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
function fixture(reply: (frame: Frame, send: (frame: Frame) => void) => void, product = COPILOT_ACP) {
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
  const spawn = vi.fn(() => child)
  const context = { subprocess: { spawn } }
  const provider = new AcpManagedProvider(context as never, product, { binaryPath, models: [], env: {}, startupTimeoutMs: 5000, disposeGraceMs: 50 })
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
  return { child, provider, sent, events, request, spawn, approve, persistBinding, send }
}

const newSession = { sessionId: 'native-1', configOptions: [{ id: 'm', category: 'model', type: 'select' }] }
const initialize = { protocolVersion: 1, agentCapabilities: { loadSession: true } }

function update(send: (frame: Frame) => void, sessionUpdate: string, fields: Record<string, unknown>) {
  send({ method: 'session/update', params: { sessionId: 'native-1', update: { sessionUpdate, ...fields } } })
}

describe('managed ACP provider', () => {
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
    expect(f.sent.find(item => item.method === 'initialize')?.params).toMatchObject({ clientInfo: { name: 'dsh-together' }, clientCapabilities: {} })
    expect(f.sent.find(item => item.method === 'session/set_config_option')?.params).toEqual({ sessionId: 'native-1', configId: 'm', value: 'fixture-selected' })
    expect(f.persistBinding).toHaveBeenCalledWith(expect.objectContaining({ cursor: 0, nativeSessionId: 'native-1' }))
    expect(f.events.map(event => event.type)).toEqual(['tool-started', 'tool-completed', 'assistant-delta', 'assistant'])
    expect(result).toMatchObject({ status: 'completed', binding: { cursor: 1, nativeSessionId: 'native-1' } })
    expect(f.child.waitForExit).toHaveBeenCalled()
  })

  it('rejects unsupported sandbox and auto-approval policies before spawning', async () => {
    const f = fixture(() => {})
    await expect(f.provider.runTurn({ ...f.request, permission: { ...f.request.permission, sandbox: 'workspace-write' } })).rejects.toThrow(/cannot enforce the DSH sandbox/u)
    await expect(f.provider.runTurn({ ...f.request, permission: { ...f.request.permission, autoApprove: true } })).rejects.toThrow(/interactive approval/u)
    expect(f.spawn).not.toHaveBeenCalled()
  })

  it('loads the exact native thread, ignores replay, and cancels the prompt', async () => {
    const abort = new AbortController()
    const f = fixture((frame, send) => {
      if (frame.method === 'initialize') send({ id: frame.id!, result: initialize })
      if (frame.method === 'session/load') {
        update(send, 'agent_message_chunk', { content: { type: 'text', text: 'Already shown' } })
        send({ id: frame.id!, result: {} })
      }
      if (frame.method === 'session/prompt') abort.abort(new Error('test cancel'))
    })
    await expect(f.provider.runTurn({ ...f.request, signal: abort.signal,
      binding: { nativeSessionId: 'native-1', cursor: 4, updatedAt: '2026-11-26T00:00:00Z' },
    })).rejects.toThrow('test cancel')
    expect(f.sent.map(item => item.method)).toEqual(['initialize', 'session/load', 'session/prompt', 'session/cancel'])
    expect(f.events).toEqual([])
    expect(f.child.terminate).toHaveBeenCalled()
  })

  it('launches OpenCode over stdio and records delivery before sending four ordered prompt blocks', async () => {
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
      prompt: ['Rules', 'Extra', 'Previous work', 'Verbatim request'].map(text => ({ type: 'text', text })),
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

  it('does not silently open a new thread when resume is not advertised', async () => {
    const f = fixture((frame, send) => { if (frame.method === 'initialize') send({ id: frame.id!, result: { protocolVersion: 1 } }) })
    await expect(f.provider.runTurn({ ...f.request,
      binding: { nativeSessionId: 'native-1', cursor: 4, updatedAt: '2026-11-26T00:00:00Z' },
    })).rejects.toThrow('existing thread was not replaced')
    expect(f.sent.map(item => item.method)).toEqual(['initialize'])
  })
})
