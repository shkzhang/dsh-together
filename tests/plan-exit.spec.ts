import { testPreStep } from './tool-turn-fixture.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { HarnessProvider, HarnessTurnRequest } from '../src/contracts.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { testAgent, testSession } from './harness.ts'

const roots: string[] = []
const contexts: Context[] = []

function input(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

function providerInfo(id: 'claude' | 'codex'): HarnessProvider['info'] {
  return {
    id,
    name: `Fake ${id}`,
    transport: 'managed-cli',
    capabilities: [
      { id: 'native-session-resume', availability: 'native', detail: 'test' },
      { id: 'plan', availability: 'native', detail: 'test' },
    ],
  }
}

async function mount(root: string): Promise<Context> {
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

/** One provider whose leg reports the requested events then answers. */
function planProvider(
  id: 'claude' | 'codex',
  leg: (request: HarnessTurnRequest) => void,
): HarnessProvider {
  return {
    info: providerInfo(id),
    runTurn: vi.fn(async request => {
      leg(request)
      request.emit({
        type: 'assistant',
        id: 'final',
        phase: 'final',
        content: [{ type: 'text', text: 'Plan ready.' }],
        model: 'fake-model',
      })
      return {
        status: 'completed',
        binding: {
          nativeSessionId: 'native-1',
          turnId: 'turn-1',
          cursor: 1,
          updatedAt: new Date().toISOString(),
        },
      }
    }),
  }
}

async function runPlanTurn(ctx: Context, root: string, key: string, id: 'claude' | 'codex') {
  const session = testSession(root, key)
  const agent = testAgent(ctx, session)
  await ctx.federatedHarness.select(agent, id, 'plan')
  session.append('turn/start', { turn: 1 })
  const message = input('plan the refactor')
  const decision = await testPreStep(ctx, ctx as never, 'agent/pre-step', {
    agent, messages: [message], turn: 1, step: 1, signal: new AbortController().signal,
  }, async () => ({ kind: 'enter' as const, messages: [message] }))
  expect(decision).toEqual({ kind: 'reject' })
  return { session, agent }
}

describe('native plan exit follows the product', () => {
  it('a successful native ExitPlanMode call logs plan/mode inactive and the sidecar follows', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-plan-exit-'))
    roots.push(root)
    const ctx = await mount(root)
    ctx.federatedHarness.register(planProvider('claude', request => {
      request.emit({ type: 'tool-started', id: 'exit-1', name: 'ExitPlanMode', arguments: {} })
      request.emit({ type: 'tool-completed', id: 'exit-1', output: 'approved', isError: false })
    }))
    const { session, agent } = await runPlanTurn(ctx, root, 'plan-exit-claude', 'claude')

    const exit = session.snapshotEvents().filter(event => event.type === 'plan/mode')
    expect(exit).toHaveLength(1)
    expect(exit[0]).toMatchObject({ data: { active: false } })
    // The logged exit feeds session/event; the sidecar follows so the next
    // seat read runs the default mode.
    ctx.emit('session/event', session, exit[0]!)
    await vi.waitFor(async () => {
      const sidecar = JSON.parse(await readFile(
        join(root, '.federated', encodeURIComponent('plan-exit-claude'), 'state.v1.json'), 'utf8'))
      expect(sidecar.selected.mode).toBe('default')
    })
    expect(agent).toBeDefined()
  })

  it('a rejected native exit keeps the session in plan mode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-plan-exit-'))
    roots.push(root)
    const ctx = await mount(root)
    ctx.federatedHarness.register(planProvider('claude', request => {
      request.emit({ type: 'tool-started', id: 'exit-1', name: 'ExitPlanMode', arguments: {} })
      request.emit({ type: 'tool-completed', id: 'exit-1', output: 'rejected', isError: true })
    }))
    const { session } = await runPlanTurn(ctx, root, 'plan-exit-rejected', 'claude')
    expect(session.snapshotEvents().filter(event => event.type === 'plan/mode')).toHaveLength(0)
  })

  it('a codex plan turn does not invent an exit tool absent from native admission', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-plan-exit-'))
    roots.push(root)
    const ctx = await mount(root)
    let names: string[] = []
    ctx.federatedHarness.register(planProvider('codex', request => {
      const args = request.federatedMcp!.args
      const directory = args[args.indexOf('--handoff') + 1]!
      // Inspect while the owning turn is live; cleanup invalidates its manifest.
      names = JSON.parse(readFileSync(join(directory, 'shared-tools.json'), 'utf8')).tools.map((tool: { name: string }) => tool.name)
    }))
    await runPlanTurn(ctx, root, 'plan-exit-codex', 'codex')

    expect(names).not.toContain('dsh_tool_exit_plan_mode')
  })
})

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
