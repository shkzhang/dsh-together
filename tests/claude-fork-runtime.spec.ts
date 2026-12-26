/**
 * Integration tests for Claude Code seeded forks: real DSH SessionStore.fork,
 * Together runtime pre-step, and a fake Claude provider recording forkThread
 * and runTurn across mid-history rewind, tail fork, pre-turn /harness select,
 * cross-harness switch, and SDK refusal fallback.
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type SessionSeq } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import type { HarnessTurnRequest } from '../src/contracts.ts'
import { parseFederatedState } from '../src/state.ts'
import { testPreStep } from './tool-turn-fixture.ts'

const UUID_PARENT = '11111111-1111-4111-8111-111111111111'
const UUID_TURN1 = '22222222-2222-4222-8222-222222222222'
const UUID_TURN2 = '33333333-3333-4333-8333-333333333333'
const UUID_FORKED = '44444444-4444-4444-8444-444444444444'
const UUID_FRESH = '55555555-5555-4555-8555-555555555555'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function claudeAnswer(turn: number, id: string, text: string) {
  return {
    stream: [],
    turn,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: {
        kind: 'model',
        provider: 'federated/claude',
        model: 'claude-sonnet-4-5',
        replayState: { schema: 'dsh.federated.replay.v1', harness: 'claude', nativeMessageId: id, phase: 'unknown' },
      } as never,
    }),
  }
}

describe('Claude seeded fork runtime', () => {
  async function setup(options: { failFork?: boolean; forkAt?: 'turn1' | 'tail' } = {}) {
    const root = await mkdtemp(join(tmpdir(), 'together-claude-fork-runtime-'))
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
    const forkThread = vi.fn(async (_thread: string, _upToMessageId: string, _cwd: string, _signal: AbortSignal, model?: string) => {
      if (options.failFork === true) throw new Error('Session file not found')
      return {
        nativeSessionId: UUID_FORKED,
        cursor: 0,
        updatedAt: new Date().toISOString(),
        ...(model === undefined ? {} : { model }),
      }
    })
    const runTurn = vi.fn(async (request: HarnessTurnRequest) => {
      request.emit({
        type: 'assistant',
        id: '66666666-6666-4666-8666-666666666666',
        phase: 'unknown',
        content: [{ type: 'text', text: 'continued in forked claude session' }],
      })
      return {
        status: 'completed' as const,
        binding: {
          nativeSessionId: request.binding?.nativeSessionId ?? UUID_FRESH,
          cursor: (request.binding?.cursor ?? 0) + 1,
          updatedAt: new Date().toISOString(),
        },
      }
    })
    ctx.federatedHarness.register({
      info: { id: 'claude', name: 'Fake Claude', transport: 'managed-sdk', capabilities: [], models: [] } as never,
      forkThread: forkThread as never,
      runTurn: runTurn as never,
    })

    // Parent DSH session with two completed Claude turns.
    const parent = ctx.sessions.create(SessionId('fork-parent'), { meta: { cwd: root, delegationDepth: 0 } })
    parent.append('turn/start', { turn: 1 })
    parent.append('user/message', user('turn 1 question'), { surfaceOp: 'append' })
    parent.append('step/start', { turn: 1, step: 1 })
    parent.append('assistant/message', claudeAnswer(1, UUID_TURN1, 'turn 1 answer'), { surfaceOp: 'append' })
    parent.append('step/end', { turn: 1, step: 1 })
    const turn1End = parent.append('turn/end', { turn: 1, reason: { kind: 'blocked' } })

    parent.append('turn/start', { turn: 2 })
    parent.append('user/message', user('turn 2 question'), { surfaceOp: 'append' })
    parent.append('step/start', { turn: 2, step: 1 })
    parent.append('assistant/message', claudeAnswer(2, UUID_TURN2, 'turn 2 answer'), { surfaceOp: 'append' })
    parent.append('step/end', { turn: 2, step: 1 })
    parent.append('turn/end', { turn: 2, reason: { kind: 'blocked' } })

    const parentDir = join(root, '.handoff', 'fork-parent')
    await mkdir(parentDir, { recursive: true })
    await writeFile(join(parentDir, 'state.v1.json'), JSON.stringify({
      schema: 'dsh.federated.state.v1',
      dshSessionId: 'fork-parent',
      selected: { harness: 'claude', mode: 'default', model: 'claude-sonnet-4-5' },
      bindings: {
        claude: {
          nativeSessionId: UUID_PARENT,
          cursor: 2,
          updatedAt: '2026-12-23T00:00:00.000Z',
          lastUuid: UUID_TURN2,
          projectedEvents: Number(parent.seq),
        },
      },
      lastRunHarness: 'claude',
      handoffRequired: false,
      updatedAt: '2026-12-23T00:00:00.000Z',
    }))

    const boundary: SessionSeq | undefined = options.forkAt === 'tail' ? undefined : turn1End.seq
    const child = ctx.sessions.fork(parent, boundary, SessionId('fork-child'))
    const agent = {
      id: child.id,
      options: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
      session: child,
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
    } as unknown as Agent
    return { root, ctx, parent, child, agent, forkThread, runTurn }
  }

  async function runBranchTurn(ctx: Context, agent: Agent, text = 'rewritten turn 2 question') {
    const turn = 3
    agent.session.append('turn/start', { turn })
    const message = user(text)
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    return testPreStep(ctx, ctx, 'agent/pre-step', {
      agent,
      messages: [message],
      turn,
      step: 1,
      signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter', messages: [message] }))
  }

  it('forks the native Claude session at a mid-history rewind cut and skips handoff', async () => {
    const { root, ctx, child, agent, forkThread, runTurn } = await setup({ forkAt: 'turn1' })
    const decision = await runBranchTurn(ctx, agent)
    expect(decision).toEqual({ kind: 'reject' })
    expect(forkThread).toHaveBeenCalledTimes(1)
    expect(forkThread.mock.calls[0]).toEqual([
      UUID_PARENT, UUID_TURN1, root, expect.any(AbortSignal), 'claude-sonnet-4-5',
    ])
    expect(runTurn).toHaveBeenCalledTimes(1)
    const request = runTurn.mock.calls[0]![0] as HarnessTurnRequest
    expect(request.binding?.nativeSessionId).toBe(UUID_FORKED)
    expect(request.handoffPath).toBeUndefined()
    expect(child.snapshotEvents().some(event =>
      event.type === 'tool/call' && event.data.name === 'federated_handoff')).toBe(false)
    const state = parseFederatedState(
      JSON.parse(await readFile(join(root, '.handoff', 'fork-child', 'state.v1.json'), 'utf8')),
      'fork-child',
    )
    expect(state.bindings.claude?.nativeSessionId).toBe(UUID_FORKED)
    expect(state.parentSessionId).toBe('fork-parent')
  })

  it('creates an independent native Claude session on a tail fork instead of sharing the parent thread', async () => {
    const { root, ctx, agent, forkThread, runTurn } = await setup({ forkAt: 'tail' })
    const decision = await runBranchTurn(ctx, agent, 'tail branch question')
    expect(decision).toEqual({ kind: 'reject' })
    expect(forkThread).toHaveBeenCalledTimes(1)
    expect(forkThread.mock.calls[0]).toEqual([
      UUID_PARENT, UUID_TURN2, root, expect.any(AbortSignal), 'claude-sonnet-4-5',
    ])
    const request = runTurn.mock.calls[0]![0] as HarnessTurnRequest
    expect(request.binding?.nativeSessionId).toBe(UUID_FORKED)
    expect(request.binding?.nativeSessionId).not.toBe(UUID_PARENT)
    expect(request.handoffPath).toBeUndefined()
  })

  it('still triggers native Claude fork when /harness claude is explicitly selected before the first turn', async () => {
    const { root, ctx, agent, forkThread, runTurn } = await setup({ forkAt: 'turn1' })
    // Mirrors @harness-together/rewind re-applying `/harness claude default claude-sonnet-4-5`
    // right after forking and before submitting the rewritten message.
    await ctx.federatedHarness.select(agent, 'claude', 'default', 'claude-sonnet-4-5')
    const decision = await runBranchTurn(ctx, agent, 'rewritten after select')
    expect(decision).toEqual({ kind: 'reject' })
    expect(forkThread).toHaveBeenCalledTimes(1)
    expect(forkThread.mock.calls[0]).toEqual([
      UUID_PARENT, UUID_TURN1, root, expect.any(AbortSignal), 'claude-sonnet-4-5',
    ])
    const request = runTurn.mock.calls[0]![0] as HarnessTurnRequest
    expect(request.binding?.nativeSessionId).toBe(UUID_FORKED)
    expect(request.handoffPath).toBeUndefined()
  })

  it('falls back cleanly to a handoff when Claude SDK forkSession fails', async () => {
    const { root, ctx, agent, forkThread, runTurn } = await setup({ failFork: true, forkAt: 'turn1' })
    const decision = await runBranchTurn(ctx, agent)
    expect(decision).toEqual({ kind: 'reject' })
    expect(forkThread).toHaveBeenCalledTimes(1)
    expect(runTurn).toHaveBeenCalledTimes(1)
    const request = runTurn.mock.calls[0]![0] as HarnessTurnRequest
    expect(request.binding).toBeUndefined()
    expect(request.handoffPath).toBeDefined()
    const state = parseFederatedState(
      JSON.parse(await readFile(join(root, '.handoff', 'fork-child', 'state.v1.json'), 'utf8')),
      'fork-child',
    )
    expect(state.bindings.claude?.nativeSessionId).toBe(UUID_FRESH)
    expect(state.bindings.claude?.nativeSessionId).not.toBe(UUID_PARENT)
  })
})
