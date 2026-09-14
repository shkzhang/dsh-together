import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, Inbox } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session as SessionType } from '@deepseek-ai/dsh-session'
import type { HarnessProvider } from '../src/contracts.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { testSession } from './harness.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-federated-steering-'))
  roots.push(root)
  return root
}

async function mount(): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin((pluginCtx) => {
    new FederatedHarnessRuntime(pluginCtx, {
      handoffRoot: '.federated',
      newConversationDefaults: { harness: 'dsh', mode: 'default' },
      maxHistoryMessages: 20,
    })
  })
  return ctx
}

function input(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function textOf(message: UserMessage): string {
  return message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

function provider(runTurn: HarnessProvider['runTurn']): HarnessProvider {
  return {
    info: {
      id: 'codex',
      name: 'Fake Codex',
      transport: 'managed-cli',
      capabilities: [{ id: 'mid-turn-steering', availability: 'native', detail: 'test' }],
      models: [{ id: 'gpt-test', name: 'GPT Test' }],
      defaultModel: 'gpt-test',
    },
    runTurn,
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

/**
 * Agent whose next-step inbox behaves like the loop's own, so a test can steer
 * exactly as the composer does: queue the message, then publish its insertion.
 */
function inboxAgent(ctx: Context, session: SessionType): { agent: Agent; steer(message: UserMessage): void } {
  const scope = ctx.plugin(() => {})
  const nextStep: UserMessage[] = []
  const inbox: Inbox = {
    get nextTurn(): readonly UserMessage[] { return [] },
    get nextStep(): readonly UserMessage[] { return nextStep },
    clear(): void { nextStep.length = 0 },
    append(target, message): void { if (target === 'next-step') nextStep.push(message) },
    prepend(target, message): void { if (target === 'next-step') nextStep.unshift(message) },
    replace: () => false,
    remove: (messageId) => {
      const index = nextStep.findIndex(candidate => candidate.id === messageId)
      if (index < 0) return false
      nextStep.splice(index, 1)
      return true
    },
    splice: () => [],
  }
  const agent: Agent = {
    id: session.id,
    options: {},
    session,
    inbox,
    status: 'running',
    ctx: scope.ctx,
    cancel() {},
    whenIdle: () => Promise.resolve(),
    runMaintenance: task => task(new AbortController().signal),
    send() {},
    followup() {},
    steer: (message) => {
      nextStep.push(message)
      scope.ctx.emit('agent/inbox/inserted', { agent, message })
    },
    inject() {},
  }
  return { agent, steer: message => { agent.steer(message) } }
}

/** Run one accepted pre-step through the runtime's own listener chain. */
async function runStep(ctx: Context, agent: Agent, message: UserMessage) {
  return await ctx.waterfall(ctx as never, 'agent/pre-step', {
    agent,
    messages: [message],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter' as const, messages: [message] }))
}

describe('mid-turn steering', () => {
  it('hands a message sent mid-turn to the running provider turn', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const registered = deferred<void>()
    const delivered = deferred<string>()
    ctx.federatedHarness.register(provider(async (request) => {
      request.emit({
        type: 'assistant',
        id: 'before-steer',
        phase: 'final',
        content: [{ type: 'text', text: 'Refactoring the loader.' }],
      })
      request.steering(async (message) => { delivered.resolve(message.text) })
      registered.resolve()
      expect(await delivered.promise).toBe('also update the docs')
      request.emit({
        type: 'assistant',
        id: 'after-steer',
        phase: 'final',
        content: [{ type: 'text', text: 'Docs updated.' }],
      })
      return {
        status: 'completed',
        binding: { nativeSessionId: 'thread-1', cursor: 2, updatedAt: '2026-09-11T00:00:00.000Z' },
      }
    }))

    const session = testSession(cwd, 'runtime-steer-forward')
    const { agent, steer } = inboxAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    session.append('turn/start', { turn: 1 })
    const running = runStep(ctx, agent, input('start the refactor'))
    await registered.promise
    steer(input('also update the docs'))

    await expect(running).resolves.toEqual({ kind: 'enter', messages: [] })
    // The product took the message, so it left the inbox…
    expect(agent.inbox.nextStep).toEqual([])
    // …and the transcript carries it between the two native answers.
    expect(session.snapshotEvents().flatMap(event =>
      event.type === 'user/message' ? [textOf(event.data)] : [])).toEqual([
      'start the refactor',
      'also update the docs',
    ])
    // Both native messages landed in the Step that was still open, so the Step
    // carries them as its own ordered text blocks.
    expect(session.snapshotEvents().flatMap(event =>
      event.type === 'assistant/message'
        ? event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : [])
        : [])).toEqual([
      'Refactoring the loader.',
      'Docs updated.',
    ])
  })

  it('returns a refused mid-turn message to the next step', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const registered = deferred<void>()
    const refused = deferred<void>()
    ctx.federatedHarness.register(provider(async (request) => {
      request.steering(async () => {
        refused.resolve()
        throw new Error('Codex has no active turn to steer')
      })
      registered.resolve()
      await refused.promise
      request.emit({
        type: 'assistant',
        id: 'answer',
        phase: 'final',
        content: [{ type: 'text', text: 'Done without the guidance.' }],
      })
      return {
        status: 'completed',
        binding: { nativeSessionId: 'thread-2', cursor: 1, updatedAt: '2026-09-11T00:00:00.000Z' },
      }
    }))

    const session = testSession(cwd, 'runtime-steer-refused')
    const { agent, steer } = inboxAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    session.append('turn/start', { turn: 1 })
    const running = runStep(ctx, agent, input('start the refactor'))
    await registered.promise
    const guidance = input('also update the docs')
    steer(guidance)

    await expect(running).resolves.toEqual({ kind: 'enter', messages: [] })
    await vi.waitFor(() => { expect(agent.inbox.nextStep).toEqual([guidance]) })
    expect(session.snapshotEvents().flatMap(event =>
      event.type === 'user/message' ? [textOf(event.data)] : [])).toEqual(['start the refactor'])
  })

  it('leaves a message queued when the product offers no steering channel', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    ctx.federatedHarness.register(provider(async (request) => {
      request.emit({
        type: 'assistant',
        id: 'answer',
        phase: 'final',
        content: [{ type: 'text', text: 'No steering here.' }],
      })
      return {
        status: 'completed',
        binding: { nativeSessionId: 'thread-3', cursor: 1, updatedAt: '2026-09-11T00:00:00.000Z' },
      }
    }))

    const session = testSession(cwd, 'runtime-steer-unsupported')
    const { agent, steer } = inboxAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    session.append('turn/start', { turn: 1 })
    const running = runStep(ctx, agent, input('start the refactor'))
    const guidance = input('also update the docs')
    steer(guidance)

    await expect(running).resolves.toEqual({ kind: 'enter', messages: [] })
    expect(agent.inbox.nextStep).toEqual([guidance])
    expect(session.snapshotEvents().flatMap(event =>
      event.type === 'user/message' ? [textOf(event.data)] : [])).toEqual(['start the refactor'])
  })
})
