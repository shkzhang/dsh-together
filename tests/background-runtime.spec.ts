import { testPreStep } from './tool-turn-fixture.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HarnessTurnRequest } from '../src/contracts.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { testAgent, testSession } from './harness.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'claude-background-runtime-'))
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  const requests: HarnessTurnRequest[] = []
  const closeSession = vi.fn(async () => {})
  const dispose = vi.fn(async () => {})
  let valid = true
  await ctx.plugin(scope => {
    new FederatedHarnessRuntime(scope, {
      handoffRoot: join(root, 'sessions'), maxHistoryMessages: 20,
      remoteSettingsPath: join(root, 'settings.json'), newConversationDefaults: { harness: 'dsh', mode: 'default' },
    })
    scope.federatedHarness.register({
      info: { id: 'claude', name: 'Claude Code', transport: 'managed-sdk', capabilities: [], models: [] },
      hasContinuation: (_id, token) => valid && token === 'live-connection', closeSession, dispose,
      runTurn: async request => {
        requests.push(request)
        if (request.continuation === undefined) {
          request.emit({ type: 'assistant', id: 'answer', phase: 'final', content: [{ type: 'text', text: 'done' }] })
        } else {
          request.emit({ type: 'native-notice', id: 'task-status', text: 'Monitor expired', summary: 'Monitor expired', modelInput: false })
        }
        return { status: 'completed', binding: { nativeSessionId: 'native-session', cursor: requests.length, updatedAt: '2026-11-11T00:00:00.000Z' } }
      },
    })
  })
  const session = testSession(root, 'background-runtime')
  const agent = testAgent(ctx, session)
  await ctx.federatedHarness.select(agent, 'claude', 'default')
  let turn = 0
  async function run(background = false) {
    turn += 1
    const message = createUserMessage({
      source: background
        ? { kind: 'federated-background', harness: 'claude', continuation: 'live-connection', form: 'notice', summary: 'Claude Code' }
        : { kind: 'user' },
      content: [{ type: 'text', text: background ? 'Claude Code' : 'monitor training' }],
    })
    session.append('turn/start', { turn })
    const decision = await testPreStep(ctx, ctx as never, 'agent/pre-step', {
      agent, messages: [message], turn, step: 1, signal: new AbortController().signal,
    }, async () => ({ kind: 'enter' as const, messages: [message] }))
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
    return decision
  }
  return { ctx, agent, session, requests, closeSession, dispose, run, invalidate: () => { valid = false } }
}

describe('background continuation routing', () => {
  it('attaches a valid wake to a new turn and allows a task-status-only completion', async () => {
    const f = await fixture()
    await f.run()
    await expect(f.run(true)).resolves.toEqual({ kind: 'reject' })
    expect(f.requests).toHaveLength(2)
    expect(f.requests[1]?.continuation).toBe('live-connection')
    expect(f.session.deriveMessages()).toContainEqual(expect.objectContaining({
      source: expect.objectContaining({ kind: 'federated-background', nativeId: 'task-status' }),
      content: [{ type: 'text', text: 'Monitor expired' }],
    }))
  })

  it('drops a stale wake without sending its marker as a fresh model prompt', async () => {
    const f = await fixture()
    await f.run()
    f.invalidate()
    await expect(f.run(true)).resolves.toEqual({ kind: 'reject' })
    expect(f.requests).toHaveLength(1)
  })

  it('closes an idle Claude connection on a route switch and never forwards its wake to DSH', async () => {
    const f = await fixture()
    await f.run()
    await f.ctx.federatedHarness.select(f.agent, 'dsh', 'default')
    expect(f.closeSession).toHaveBeenCalledWith(f.session.id)
    await expect(f.run(true)).resolves.toEqual({ kind: 'reject' })
    expect(f.requests).toHaveLength(1)
  })

  it('awaits provider disposal when its plugin scope unloads', async () => {
    const f = await fixture()
    await f.ctx.fiber.dispose()
    expect(f.dispose).toHaveBeenCalledOnce()
  })
})
