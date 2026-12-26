import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { acpTailForkReady } from '../src/acp-fork.ts'
import type { HarnessTurnRequest } from '../src/contracts.ts'
import { AcpManagedProvider, OPENCODE_ACP } from '../src/providers/acp.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { parseFederatedState } from '../src/state.ts'
import { testPreStep } from './tool-turn-fixture.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function acpAnswer(turn: number, text: string) {
  return {
    stream: [],
    turn,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: {
        kind: 'model',
        provider: 'federated/opencode',
        model: 'opencode-model',
        replayState: { schema: 'dsh.federated.replay.v1', harness: 'opencode', nativeMessageId: `acp:${turn}:0`, phase: 'final' },
      } as never,
    }),
  }
}

type Frame = { readonly id?: number | string; readonly method?: string; readonly params?: unknown; readonly result?: unknown; readonly error?: unknown }

describe('ACP exact-tail native fork', () => {
  it('calls session/fork when advertised and rejects when unsupported', async () => {
    const root = await mkdtemp(join(tmpdir(), 'together-acp-fork-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const binaryPath = join(root, process.platform === 'win32' ? 'opencode.exe' : 'opencode')
    await writeFile(binaryPath, '', { mode: 0o700 })

    function makeProvider(advertiseFork: boolean, returnedId = 'acp-forked-2') {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const sent: Frame[] = []
      const send = (frame: Frame) => { stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`) }
      let markExited!: () => void
      const exited = new Promise<void>(resolve => { markExited = resolve })
      const child: SubprocessHandle = {
        stdin, stdout, stderr: undefined, control: undefined, collected: {},
        done: exited.then(() => ({ exitCode: 0, signal: null })),
        terminate: vi.fn(() => { markExited(); stdout.end(); stdin.end() }),
        waitForExit: vi.fn(async () => { await exited; return true }),
      }
      stdin.setEncoding('utf8').on('data', (chunk: string) => {
        for (const line of chunk.trim().split('\n')) {
          const frame = JSON.parse(line) as Frame
          sent.push(frame)
          queueMicrotask(() => {
            if (frame.method === 'initialize') {
              send({
                id: frame.id!,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { sessionCapabilities: advertiseFork ? { fork: {} } : {} },
                },
              })
            } else if (frame.method === 'session/fork') {
              send({ id: frame.id!, result: { sessionId: returnedId } })
            }
          })
        }
      })
      const provider = new AcpManagedProvider({ subprocess: { spawn: () => child } } as never, OPENCODE_ACP, {
        binaryPath, models: [], env: {}, startupTimeoutMs: 5_000, steerCancelTimeoutMs: 100, quotaWarmupMs: 0, disposeGraceMs: 50,
      })
      return { provider, sent }
    }

    const supported = makeProvider(true)
    const binding = await supported.provider.forkThread('acp-parent-1', '', root, new AbortController().signal, 'opencode-model')
    expect(binding).toMatchObject({ nativeSessionId: 'acp-forked-2', cursor: 0, model: 'opencode-model' })
    expect(supported.sent.find(f => f.method === 'session/fork')?.params).toEqual({
      sessionId: 'acp-parent-1', cwd: root, mcpServers: [],
    })

    const unsupported = makeProvider(false)
    await expect(unsupported.provider.forkThread('acp-parent-1', '', root, new AbortController().signal))
      .rejects.toThrow(/did not advertise ACP session\/fork/u)
  })

  it('uses native ACP fork only at exact tail and falls back to handoff on mid-history cuts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'together-acp-fork-runtime-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(scope => {
      new FederatedHarnessRuntime(scope, {
        handoffRoot: '.handoff',
        newConversationDefaults: { harness: 'dsh', mode: 'default' },
        maxHistoryMessages: 20,
        remoteSettingsPath: join(root, 'settings.json'),
      })
    })
    const forkThread = vi.fn(async (_thread: string, _lastTurnId: string, _cwd: string, _signal: AbortSignal, model?: string) => ({
      nativeSessionId: 'acp-forked-tail',
      cursor: 0,
      updatedAt: new Date().toISOString(),
      ...(model === undefined ? {} : { model }),
    }))
    const runTurn = vi.fn(async (request: HarnessTurnRequest) => {
      request.emit({ type: 'assistant', id: 'acp:3:0', phase: 'final', content: [{ type: 'text', text: 'acp branch reply' }] })
      return {
        status: 'completed' as const,
        binding: { nativeSessionId: request.binding?.nativeSessionId ?? 'acp-fresh-handoff', cursor: 1, updatedAt: new Date().toISOString() },
      }
    })
    ctx.federatedHarness.register({
      info: { id: 'opencode', name: 'Fake OpenCode', transport: 'managed-cli', capabilities: [], models: [] } as never,
      forkThread: forkThread as never,
      runTurn: runTurn as never,
    })

    const parent = ctx.sessions.create(SessionId('acp-parent'), { meta: { cwd: root, delegationDepth: 0 } })
    parent.append('turn/start', { turn: 1 })
    parent.append('user/message', user('turn 1'), { surfaceOp: 'append' })
    parent.append('step/start', { turn: 1, step: 1 })
    parent.append('assistant/message', acpAnswer(1, 'answer 1'), { surfaceOp: 'append' })
    parent.append('step/end', { turn: 1, step: 1 })
    const turn1End = parent.append('turn/end', { turn: 1, reason: { kind: 'blocked' } })

    parent.append('turn/start', { turn: 2 })
    parent.append('user/message', user('turn 2'), { surfaceOp: 'append' })
    parent.append('step/start', { turn: 2, step: 1 })
    parent.append('assistant/message', acpAnswer(2, 'answer 2'), { surfaceOp: 'append' })
    parent.append('step/end', { turn: 2, step: 1 })
    const projectedAtTurn2 = Number(parent.seq)
    parent.append('turn/end', { turn: 2, reason: { kind: 'blocked' } })

    const parentDir = join(root, '.handoff', 'acp-parent')
    await mkdir(parentDir, { recursive: true })
    await writeFile(join(parentDir, 'state.v1.json'), JSON.stringify({
      schema: 'dsh.federated.state.v1',
      dshSessionId: 'acp-parent',
      selected: { harness: 'opencode', mode: 'default', model: 'opencode-model' },
      bindings: {
        opencode: {
          nativeSessionId: 'acp-parent-native',
          cursor: 2,
          updatedAt: '2026-12-23T00:00:00.000Z',
          projectedEvents: projectedAtTurn2,
        },
      },
      lastRunHarness: 'opencode',
      handoffRequired: false,
      updatedAt: '2026-12-23T00:00:00.000Z',
    }))

    const makeAgent = (session: Session) => ({
      id: session.id,
      options: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
      session,
      status: 'idle',
      ctx: { get: () => undefined },
      inbox: { nextTurn: [], nextStep: [], clear() {}, append() {}, prepend() {}, replace: () => false, remove: () => false, splice: () => [] },
      cancel() {},
      whenIdle: () => Promise.resolve(),
      send() {},
      followup() {},
      steer() {},
      inject() {},
      runMaintenance: (task: (signal: AbortSignal) => Promise<unknown>) => task(new AbortController().signal),
    } as unknown as Agent)

    // 1. Exact tail fork -> native ACP forkThread, no handoff
    const tailChild = ctx.sessions.fork(parent, undefined, SessionId('acp-tail-child'))
    expect(acpTailForkReady(tailChild, 'opencode', projectedAtTurn2)).toBe(true)
    const tailAgent = makeAgent(tailChild)
    tailChild.append('turn/start', { turn: 3 })
    const tailMsg = user('continue at tail')
    tailChild.append('user/message', tailMsg, { surfaceOp: 'append' })
    await testPreStep(ctx, ctx, 'agent/pre-step', {
      agent: tailAgent, messages: [tailMsg], turn: 3, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter', messages: [tailMsg] }))

    expect(forkThread).toHaveBeenCalledTimes(1)
    expect(forkThread).toHaveBeenCalledWith('acp-parent-native', '', root, expect.any(AbortSignal), 'opencode-model')
    const tailReq = runTurn.mock.calls[0]![0] as HarnessTurnRequest
    expect(tailReq.binding?.nativeSessionId).toBe('acp-forked-tail')
    expect(tailReq.handoffPath).toBeUndefined()

    // 2. Mid-history cut at turn 1 -> cannot use ACP session/fork -> falls back to handoff
    const midChild = ctx.sessions.fork(parent, turn1End.seq, SessionId('acp-mid-child'))
    expect(acpTailForkReady(midChild, 'opencode', projectedAtTurn2)).toBe(false)
    const midAgent = makeAgent(midChild)
    midChild.append('turn/start', { turn: 2 })
    const midMsg = user('rewrite turn 2')
    midChild.append('user/message', midMsg, { surfaceOp: 'append' })
    await testPreStep(ctx, ctx, 'agent/pre-step', {
      agent: midAgent, messages: [midMsg], turn: 2, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter', messages: [midMsg] }))

    expect(forkThread).toHaveBeenCalledTimes(1)
    const midReq = runTurn.mock.calls[1]![0] as HarnessTurnRequest
    expect(midReq.binding).toBeUndefined()
    expect(midReq.handoffPath).toBeDefined()
    const midState = parseFederatedState(
      JSON.parse(await readFile(join(root, '.handoff', 'acp-mid-child', 'state.v1.json'), 'utf8')),
      'acp-mid-child',
    )
    expect(midState.bindings.opencode?.nativeSessionId).toBe('acp-fresh-handoff')
  })
})
