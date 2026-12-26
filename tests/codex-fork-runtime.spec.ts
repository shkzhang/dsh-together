/**
 * Integration check for Codex seeded forks: real DSH SessionStore.fork,
 * Together runtime pre-step, and a fake Codex provider that records forkThread
 * and runTurn.
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import type { HarnessTurnRequest } from '../src/contracts.ts'
import { parseFederatedState } from '../src/state.ts'
import { testPreStep } from './tool-turn-fixture.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function codexAnswer(id: string) {
  return {
    stream: [], turn: 1, step: 1,
    message: createMessage({
      role: 'assistant', content: [{ type: 'text', text: 'external answer' }],
      source: {
        kind: 'model', provider: 'federated/codex', model: 'gpt-5.6-luna',
        replayState: { schema: 'dsh.federated.replay.v1', harness: 'codex', nativeMessageId: id, phase: 'final' },
      } as never,
    }),
  }
}

describe('Codex seeded fork runtime', () => {
  async function setup(options: { failFork?: boolean } = {}) {
    const root = await mkdtemp(join(tmpdir(), 'together-codex-fork-runtime-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin((scope) => {
      new FederatedHarnessRuntime(scope, {
        handoffRoot: '.handoff', newConversationDefaults: { harness: 'dsh', mode: 'default' },
        maxHistoryMessages: 20, remoteSettingsPath: join(root, 'settings.json'),
      })
    })
    const forkThread = vi.fn(async (_thread: string, _lastTurnId: string, _cwd: string, _signal: AbortSignal, _model?: string) => {
      if (options.failFork === true) throw new Error('app-server refused thread/fork')
      return {
        nativeSessionId: 'thread-forked', cursor: 0, updatedAt: new Date().toISOString(),
        model: 'gpt-5.6-luna', transcriptPath: transcriptPath(root, 'thread-forked'),
      }
    })
    const runTurn = vi.fn(async (request: HarnessTurnRequest) => {
      request.emit({ type: 'assistant', id: 'fork-answer', phase: 'final', content: [{ type: 'text', text: 'continued in forked thread' }] })
      return {
        status: 'completed' as const,
        binding: { nativeSessionId: 'thread-forked', cursor: 1, updatedAt: new Date().toISOString(), transcriptPath: transcriptPath(root, 'thread-forked') },
      }
    })
    ctx.federatedHarness.register({
      info: { id: 'codex', name: 'Fake Codex', transport: 'managed-cli', capabilities: [] } as never,
      forkThread: forkThread as never,
      runTurn: runTurn as never,
    })
    // Parent DSH session with a completed Codex turn.
    const parent = ctx.sessions.create(SessionId('fork-parent'), { meta: { cwd: root, delegationDepth: 0 } })
    parent.append('turn/start', { turn: 1 })
    parent.append('user/message', user('parent question'), { surfaceOp: 'append' })
    parent.append('step/start', { turn: 1, step: 1 })
    parent.append('assistant/message', codexAnswer('msg_cut'), { surfaceOp: 'append' })
    parent.append('step/end', { turn: 1, step: 1 })
    parent.append('turn/end', { turn: 1, reason: { kind: 'blocked' } })
    // Parent codex rollout records which native turn completed msg_cut.
    await writeFile(transcriptPath(root, 'thread-parent'), [
      JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-cut', item: { type: 'AgentMessage', id: 'msg_cut' } } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-later', item: { type: 'AgentMessage', id: 'msg_later' } } }),
    ].join('\n') + '\n')
    // Parent sidecar and bound native thread.
    const parentDir = join(root, '.handoff', 'fork-parent')
    await mkdir(parentDir, { recursive: true })
    await writeFile(join(parentDir, 'state.v1.json'), JSON.stringify({
      schema: 'dsh.federated.state.v1', dshSessionId: 'fork-parent',
      selected: { harness: 'codex', mode: 'default', model: 'gpt-5.6-luna' },
      bindings: { codex: {
        nativeSessionId: 'thread-parent', cursor: 0, updatedAt: '2026-12-23T00:00:00.000Z',
        turnId: 'turn-later', transcriptPath: transcriptPath(root, 'thread-parent'), projectedEvents: parent.seq,
      } },
      lastRunHarness: 'codex', handoffRequired: false, updatedAt: '2026-12-23T00:00:00.000Z',
    }))
    // A real DSH fork of that session: inherited prefix through turn/end.
    const child = ctx.sessions.fork(parent, undefined, SessionId('fork-child'))
    // The user's first prompt in the branch, outside the inherited prefix.
    child.append('turn/start', { turn: 2 })
    child.append('user/message', user('branch question'), { surfaceOp: 'append' })
    const agent = {
      id: child.id, options: { provider: 'deepseek', model: 'deepseek-v4.1-flash' }, session: child, status: 'idle',
      ctx: { get: () => undefined },
      inbox: { nextTurn: [], nextStep: [], clear() {}, append() {}, prepend() {}, replace: () => false, remove: () => false, splice: () => [] },
      cancel() {}, whenIdle: () => Promise.resolve(), send() {}, followup() {}, steer() {}, inject() {},
      runMaintenance: (task: (signal: AbortSignal) => Promise<unknown>) => task(new AbortController().signal),
    } as unknown as Agent
    return { root, ctx, child, agent, parent, forkThread, runTurn }
  }

  function transcriptPath(root: string, threadId: string): string {
    return join(root, `rollout-2026-12-23T22-55-03-${threadId}.jsonl`)
  }

  async function preStep(ctx: Context, agent: Agent, signal: AbortSignal) {
    const message = user('branch question')
    return testPreStep(ctx, ctx, 'agent/pre-step', {
      agent, messages: [message], turn: 2, step: 1, signal,
    }, () => Promise.resolve({ kind: 'enter', messages: [message] }))
  }

  it('forks the native Codex thread at the exact inherited cut and skips the handoff', async () => {
    const { root, ctx, child, agent, forkThread, runTurn } = await setup()
    const decision = await preStep(ctx, agent, new AbortController().signal)
    expect(decision).toEqual({ kind: 'reject' })
    expect(forkThread).toHaveBeenCalledTimes(1)
    expect(forkThread.mock.calls[0]).toEqual(['thread-parent', 'turn-cut', root, expect.any(AbortSignal), 'gpt-5.6-luna'])
    const state = parseFederatedState(JSON.parse(await readFile(join(root, '.handoff', 'fork-child', 'state.v1.json'), 'utf8')), 'fork-child')
    expect(state.bindings.codex).toMatchObject({ nativeSessionId: 'thread-forked', transcriptPath: transcriptPath(root, 'thread-forked') })
    expect(state.bindings.codex?.turnId).toBeUndefined()
    expect(runTurn).toHaveBeenCalledTimes(1)
    const request = runTurn.mock.calls[0]![0] as HarnessTurnRequest
    expect(request.binding?.nativeSessionId).toBe('thread-forked')
    expect(request.handoffPath).toBeUndefined()
    // The branch log never gained a handoff summarize call.
    expect(child.snapshotEvents().some(event =>
      event.type === 'tool/call' && event.data.name === 'federated_handoff')).toBe(false)
  })

  it('falls back to a handoff when thread/fork is refused', async () => {
    const { root, ctx, agent, forkThread, runTurn } = await setup({ failFork: true })
    await expect(preStep(ctx, agent, new AbortController().signal)).resolves.toEqual({ kind: 'reject' })
    expect(forkThread).toHaveBeenCalledTimes(1)
    expect(runTurn).toHaveBeenCalled()
    const request = runTurn.mock.calls[0]![0] as HarnessTurnRequest
    expect(request.binding).toBeUndefined()
    expect(request.handoffPath).toBeDefined()
    // The branch binds the fresh handoff thread, never the parent's thread.
    const state = parseFederatedState(JSON.parse(await readFile(join(root, '.handoff', 'fork-child', 'state.v1.json'), 'utf8')), 'fork-child')
    expect(state.bindings.codex?.nativeSessionId).toBe('thread-forked')
    expect(state.bindings.codex?.nativeSessionId).not.toBe('thread-parent')
  })

  it('still uses native thread/fork when /harness codex is explicitly selected before the first turn', async () => {
    const { root, ctx, agent, forkThread, runTurn } = await setup()
    // Mirrors @harness-together/rewind executing `/harness codex default gpt-5.6-luna`
    // on a seeded fork prior to submitting the rewritten user message.
    await ctx.federatedHarness.select(agent, 'codex', 'default', 'gpt-5.6-luna')
    const decision = await preStep(ctx, agent, new AbortController().signal)
    expect(decision).toEqual({ kind: 'reject' })
    expect(forkThread).toHaveBeenCalledTimes(1)
    expect(forkThread.mock.calls[0]).toEqual(['thread-parent', 'turn-cut', root, expect.any(AbortSignal), 'gpt-5.6-luna'])
    const request = runTurn.mock.calls[0]![0] as HarnessTurnRequest
    expect(request.binding?.nativeSessionId).toBe('thread-forked')
    expect(request.handoffPath).toBeUndefined()
  })
})
