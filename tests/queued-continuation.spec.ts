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

async function mount(): Promise<Context> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-federated-queue-'))
  roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin((pluginCtx) => {
    new FederatedHarnessRuntime(pluginCtx, {
      handoffRoot: '.federated',
      newConversationDefaults: { harness: 'dsh', mode: 'default' },
      maxHistoryMessages: 20,
      remoteSettingsPath: join(root, 'settings.json'),
    })
  })
  return ctx
}

function input(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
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
    register: () => () => {},
    runTurn,
  }
}

/** Durable replay inbox (same shape as the real projection-driven inbox). */
function replayInbox(ctx: Context, session: SessionType): Inbox {
  const pending = (target: 'next-turn' | 'next-step'): UserMessage[] => {
    const inbox = { 'next-turn': [] as UserMessage[], 'next-step': [] as UserMessage[] }
    for (const event of session.snapshotEvents()) {
      if (event.type !== 'agent/inbox/spliced') continue
      if (event.data.target !== target) continue
      inbox[target].splice(event.data.start, event.data.removedCount ?? 0, ...event.data.inserted)
    }
    return inbox[target]
  }
  return {
    get nextTurn(): readonly UserMessage[] { return pending('next-turn') },
    get nextStep(): readonly UserMessage[] { return pending('next-step') },
    clear(): void {},
    append(target, message): void {
      session.append('agent/inbox/spliced', { target, start: pending(target).length, inserted: [message] })
      ctx.emit('agent/inbox/inserted', { agent: { id: session.id }, message })
    },
    prepend() {},
    replace: () => false,
    remove(messageId): boolean {
      for (const target of ['next-turn', 'next-step'] as const) {
        const list = pending(target)
        const index = list.findIndex(candidate => candidate.id === messageId)
        if (index < 0) continue
        session.append('agent/inbox/spliced', { target, start: index, removedCount: 1, inserted: [], outcome: 'canceled' })
        return true
      }
      return false
    },
    splice: () => [],
  }
}

describe('queued-message continuation after an external leg', () => {
  it('re-enqueues the next queued message as a followup once the external leg completes', async () => {
    const ctx = await mount()
    const cwd = '/tmp'
    const session = testSession(cwd, 'queue-continuation')
    const followups: UserMessage[] = []
    let idle = true
    const ctxForInbox = ctx.plugin(() => {}).ctx
    const inbox = replayInbox(ctxForInbox, session)
    const agent: Agent = {
      id: session.id,
      options: {},
      session,
      inbox,
      status: 'idle',
      ctx: ctxForInbox,
      cancel() {},
      whenIdle: async () => { idle = true },
      runMaintenance: task => task(new AbortController().signal),
      send() {},
      followup: (message) => { followups.push(message) },
      steer() {},
      inject() {},
    }
    // select codex as the harness
    const runtime = ctx.get('federatedHarness') as unknown as {
      state: { select(session: unknown, harness: 'codex', mode: 'default'): Promise<unknown> }
    }
    await runtime.state.select(session, 'codex', 'default')
    void runtime

    const legs: string[] = []
    let releaseSecond: (() => void) | undefined
    const secondGate = new Promise<void>(resolve => { releaseSecond = resolve })
    let call = 0
    const runTurn: HarnessProvider['runTurn'] = async (request) => {
      call += 1
      legs.push(request.prompt)
      request.emit({
        type: 'assistant',
        id: `answer-${String(call)}`,
        phase: 'final',
        content: [{ type: 'text', text: `回答 ${String(call)}` }],
      })
      if (call === 1) {
        // leg 1 still running when the user queues the follow-up message
        agent.inbox.append('next-turn', input('排队的第二条消息'))
        return { status: 'completed', binding: { nativeSessionId: 't1', cursor: 1, updatedAt: '2026-01-01T00:00:00.000Z' } }
      }
      await secondGate
      return { status: 'completed', binding: { nativeSessionId: 't2', cursor: 2, updatedAt: '2026-01-01T00:00:00.000Z' } }
    }
    ctx.effect(() => ctx.get('federatedHarness').register(provider(runTurn)))

    const runStep = async (message: UserMessage, turn: number) => {
      await ctx.waterfall(ctx as never, 'agent/pre-step', {
        agent, messages: [message], turn, step: 1, signal: new AbortController().signal,
      }, async () => ({ kind: 'enter' as const, messages: [message] }))
    }

    await runStep(input('第一条消息'), 1)
    // leg 1 completed; the detached continuation claims + re-enqueues once idle
    await vi.waitFor(() => { expect(followups).toHaveLength(1) }, 2000)
    expect(followups[0] && 'content' in followups[0] ? JSON.stringify(followups[0].content) : '').toContain('排队的第二条消息')
    // the followup rides a new pre-step (the loop's next turn)
    const followupMessage = followups[0]!
    const pendingBefore = (agent.inbox as Inbox).nextTurn.length
    void pendingBefore
    const secondPromise = runStep(followupMessage, 2)
    releaseSecond?.()
    await secondPromise
    expect(legs).toEqual(['第一条消息', '排队的第二条消息'])
    expect(idle).toBe(true)
  })
})
