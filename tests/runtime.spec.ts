import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { HarnessProvider } from '../src/contracts.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { parseFederatedState, resolveHandoffDirectory } from '../src/state.ts'
import { testAgent, testSession } from './harness.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-federated-runtime-'))
  roots.push(root)
  return root
}

async function mount(): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin((pluginCtx) => {
    new FederatedHarnessRuntime(pluginCtx, {
      handoffRoot: '.federated',
      defaultHarness: 'dsh',
      defaultMode: 'default',
      maxHistoryMessages: 20,
    })
  })
  return ctx
}

function input(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

function info(): HarnessProvider['info'] {
  return {
    id: 'codex',
    name: 'Fake Codex',
    transport: 'managed-cli',
    capabilities: [{ id: 'native-session-resume', availability: 'native', detail: 'test' }],
  }
}

describe('FederatedHarnessRuntime', () => {
  it('routes one accepted turn through the selected provider and persists its binding', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    let handoff: unknown
    const provider: HarnessProvider = {
      info: info(),
      runTurn: vi.fn(async (request) => {
        handoff = JSON.parse(await readFile(request.handoffPath, 'utf8')) as unknown
        expect(request.handoffPrompt).toContain(request.handoffPath)
        expect(request.mode).toBe('plan')
        request.emit({
          type: 'assistant',
          id: 'fake-answer',
          phase: 'final',
          content: [{ type: 'text', text: 'External answer.' }],
          model: 'fake-gpt',
        })
        return {
          status: 'completed',
          binding: {
            nativeSessionId: 'native-thread-1',
            cursor: 9,
            model: 'fake-gpt',
            updatedAt: '2026-09-11T00:00:00.000Z',
          },
        }
      }),
    }
    await ctx.plugin(Object.assign(
      (providerCtx: Context) => { providerCtx.federatedHarness.register(provider) },
      { inject: ['federatedHarness'] },
    ))

    const session = testSession(cwd, 'runtime-complete')
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'plan')
    session.append('turn/start', { turn: 1 })
    const message = input('continue the implementation')
    const next = vi.fn(async () => ({ kind: 'enter' as const, messages: [message] }))

    const decision = await ctx.waterfall(ctx as never, 'agent/pre-step', {
      agent,
      messages: [message],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, next)

    expect(decision).toEqual({ kind: 'enter', messages: [] })
    expect(next).toHaveBeenCalledOnce()
    expect(provider.runTurn).toHaveBeenCalledOnce()
    expect(handoff).toMatchObject({
      schema: 'dsh.handoff.v1',
      dshSessionId: 'runtime-complete',
      route: { from: 'dsh', to: 'codex', mode: 'plan' },
      currentInput: [{ content: [{ type: 'text', text: 'continue the implementation' }] }],
    })
    expect(session.snapshotEvents().map(event => event.type)).toEqual([
      'turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end',
    ])

    const statePath = join(resolveHandoffDirectory(cwd, '.federated', session.id), 'state.v1.json')
    const state = parseFederatedState(
      JSON.parse(await readFile(statePath, 'utf8')) as unknown,
      String(session.id),
    )
    expect(state.bindings.codex).toMatchObject({
      nativeSessionId: 'native-thread-1',
      cursor: 9,
      model: 'fake-gpt',
    })
  })

  it('pairs unfinished native tools before propagating a provider failure', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const provider: HarnessProvider = {
      info: info(),
      runTurn: async (request) => {
        request.emit({
          type: 'tool-started',
          id: 'native-tool',
          name: 'codex.command_execution',
          arguments: { command: 'false' },
        })
        throw new Error('native transport closed')
      },
    }
    ctx.federatedHarness.register(provider)
    const session = testSession(cwd, 'runtime-failure')
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    session.append('turn/start', { turn: 1 })
    const message = input('run the command')

    await expect(ctx.waterfall(ctx as never, 'agent/pre-step', {
      agent,
      messages: [message],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [message] })))
      .rejects.toThrow('native transport closed')

    const events = session.snapshotEvents()
    const call = events.find(event => event.type === 'tool/call')
    const result = events.find(event => event.type === 'tool/result')
    expect(call?.type === 'tool/call' ? call.data.callId : undefined).toBe('codex:native-tool')
    expect(result?.sourceEventSeqs).toEqual([call?.seq])
    const block = result?.type === 'tool/result' ? result.data.message.content[0] : undefined
    expect(block?.type === 'tool-result' ? block.isError : undefined).toBe(true)
    expect(events.at(-1)?.type).toBe('step/end')
  })

  it('removes a provider when the contributing Cordis fiber is disposed', async () => {
    const ctx = await mount()
    const provider: HarnessProvider = {
      info: info(),
      runTurn: async () => { throw new Error('not called') },
    }
    const fiber = await ctx.plugin(Object.assign(
      (providerCtx: Context) => { providerCtx.federatedHarness.register(provider) },
      { inject: ['federatedHarness'] },
    ))
    expect(ctx.federatedHarness.list().map(candidate => candidate.id)).toEqual(['codex'])

    await fiber.dispose()

    expect(ctx.federatedHarness.list()).toEqual([])
  })
})
