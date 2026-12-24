import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { HarnessCatalog } from '../src/catalog.ts'
import type { HarnessProvider } from '../src/contracts.ts'
import { isIsolatedAgent, isIsolatedTool, runIsolatedTurn } from '../src/isolated-session.ts'
import { createModelInsightStore } from '../src/model-insight-store.ts'
import { createTogetherHostApi } from '../src/together-host-api.ts'
import { createTogetherClientApi } from '../src/client/together-client-api.tsx'
import { zh } from '../src/client/locales.ts'
import { writeRemoteBridgeSettings } from '../src/remote-bridge.ts'
import type { FederatedHarnessRuntime } from '../src/runtime.ts'

const roots: string[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-together-api-'))
  roots.push(root)
  vi.stubEnv('DSH_HOME', root)
  return root
}

describe('TogetherHostApi & isolated turns', () => {
  it('exposes catalog, availability, insights, and change subscriptions through TogetherHostApi v1', async () => {
    const root = await makeRoot()
    const dataRoot = join(root, 'federated-harness')
    const ctx = new Context()
    const catalog = new HarnessCatalog()
    const provider: HarnessProvider = {
      info: {
        id: 'codex',
        name: 'Codex',
        transport: 'managed-cli',
        defaultModel: 'gpt-5.6-luna',
        models: [{ id: 'gpt-5.6-luna', name: 'GPT-5.6-Luna' }],
      },
      async runTurn() {
        return { status: 'completed' }
      },
    }
    const runtime = {
      provider: (id: string) => (id === 'codex' ? provider : undefined),
      select: vi.fn(async () => ({ selected: { harness: 'codex', mode: 'default', model: 'gpt-5.6-luna', effort: 'high' } })),
      sessionSelection: vi.fn(async () => ({ harness: 'codex', mode: 'default', model: 'gpt-5.6-luna' })),
      withEphemeralEffort: vi.fn(async (_session: unknown, run: () => Promise<unknown>) => run()),
    } as unknown as FederatedHarnessRuntime

    const settingsListeners = new Set<() => void>()
    const api = createTogetherHostApi({
      ctx,
      runtime,
      catalog,
      localHarnesses: async () => ['codex'],
      dataRoot,
      modelInsights: createModelInsightStore({ root: dataRoot, refreshHours: false }),
      onSettingsChanged: listener => {
        settingsListeners.add(listener)
        return () => settingsListeners.delete(listener)
      },
    })

    expect(api.apiVersion).toBe(1)
    expect(api.dataRoot).toBe(dataRoot)
    expect(api.harnessIds).toContain('dsh')
    expect(api.harnessIds).toContain('codex')
    expect(api.routerHarnessIds).toEqual(['dsh', 'codex', 'claude', 'zcode'])
    expect(await api.listLocalHarnesses()).toEqual(['codex'])
    expect(api.projectNotesFile('/tmp/demo')).toContain(dataRoot)
    expect(api.getExternalModels('dsh')).toBeUndefined()
    expect(api.getExternalModels('codex')).toMatchObject({
      defaultModel: 'gpt-5.6-luna',
      models: [{ id: 'gpt-5.6-luna', name: 'GPT-5.6-Luna' }],
    })

    writeRemoteBridgeSettings({
      dshRemoteMode: 'native',
      disabled: { cursor: true },
      modelAvailability: { codex: { 'gpt-5.6-luna': false } },
    })
    expect(api.isHarnessAvailable('codex', ['codex'])).toBe(true)
    expect(api.isHarnessAvailable('cursor', ['cursor'])).toBe(false)
    expect(api.isModelAvailable('codex', 'gpt-5.6-luna')).toBe(false)

    const onChange = vi.fn()
    const off = api.onExternalCatalogChanged(onChange)
    for (const listener of settingsListeners) listener()
    expect(onChange).toHaveBeenCalledTimes(1)
    await catalog.models('codex', async () => [{ id: 'gpt-5.6-luna', name: 'Updated' }], [])
    expect(onChange).toHaveBeenCalledTimes(2)
    off()
    for (const listener of settingsListeners) listener()
    expect(onChange).toHaveBeenCalledTimes(2)

    const insights = await api.insights.get()
    expect(insights.models.length).toBeGreaterThan(0)
    expect(api.insights.blendedPrice({ input: 10, output: 20 })).toBeCloseTo(12)
  })

  it('runs an isolated DSH turn with only its exact tools and revokes isolation even if disposal fails', async () => {
    const root = await makeRoot()
    const cwd = join(root, 'router')
    const events: unknown[] = []
    let registeredDef: unknown
    const agent = {
      session: {
        seq: 0,
        snapshotEvents: () => events,
      },
      followup: vi.fn(),
      cancel: vi.fn(),
      whenIdle: vi.fn(async () => {
        events.push(
          { type: 'assistant/message', data: { turn: 1, interrupted: false, message: createAssistantMessage({ content: [{ type: 'text', text: 'isolated ok' }] }) } },
          { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        )
      }),
    }
    const dispose = vi.fn(async () => {})
    const restrict = vi.fn()
    const suppressRuntimeContext = vi.fn()
    const ctx = new Context()
    const scope = {
      get: (key: string) => {
        if (key === 'systemPrompt') return { section: vi.fn(), suppressRuntimeContext }
        if (key === 'tools') return { restrict, register: (def: unknown) => { registeredDef = def } }
        return undefined
      },
      on: vi.fn(),
    }
    ctx.provide('agents', {
      create: vi.fn(async (opts: { setup: (scope: unknown, agent: unknown) => void }) => {
        opts.setup(scope, agent)
        expect(isIsolatedAgent(agent as never)).toBe(true)
        expect(isIsolatedTool(agent as never, registeredDef)).toBe(true)
        expect(isIsolatedTool(agent as never, { name: 'ping' })).toBe(false)
        return { agent, dispose }
      }),
    } as never)

    const runtime = { provider: () => undefined } as unknown as FederatedHarnessRuntime
    const result = await runIsolatedTurn(ctx, runtime, cwd, {
      harness: 'dsh',
      provider: 'deepseek',
      model: 'deepseek-chat',
      system: 'sys',
      input: 'hello',
      tools: [{ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }],
      execute: async () => ({ result: { ok: true } }),
      signal: new AbortController().signal,
    })

    expect(result).toBe('isolated ok')
    expect(restrict).toHaveBeenCalledWith({ allow: [] })
    expect(suppressRuntimeContext).toHaveBeenCalledOnce()
    expect(isIsolatedAgent(agent as never)).toBe(false)
    expect(isIsolatedTool(agent as never, registeredDef)).toBe(false)

    // Revokes ownership even when dispose throws
    dispose.mockRejectedValueOnce(new Error('dispose failed'))
    await expect(runIsolatedTurn(ctx, runtime, cwd, {
      harness: 'dsh',
      provider: 'deepseek',
      model: 'deepseek-chat',
      system: 'sys',
      input: 'hello',
      tools: [{ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }],
      execute: async () => ({ result: { ok: true } }),
      signal: new AbortController().signal,
    })).rejects.toThrow('dispose failed')
    expect(isIsolatedAgent(agent as never)).toBe(false)

    // Refuses non-router external harnesses
    await expect(runIsolatedTurn(ctx, runtime, cwd, {
      harness: 'cursor',
      provider: '',
      model: '',
      system: 'sys',
      input: 'hello',
      tools: [],
      execute: async () => ({ result: {} }),
      signal: new AbortController().signal,
    })).rejects.toThrow('No isolated Router session for cursor')
  })

  it('exposes TogetherClientApi v1 with localized effort labels and components', () => {
    const clientApi = createTogetherClientApi(
      {
        loadModels: async () => ({ models: [] }),
        loadQuota: async () => undefined,
        peekModels: () => undefined,
        subscribeNativeCatalog: () => () => {},
      },
      key => zh[key],
    )
    expect(clientApi.apiVersion).toBe(1)
    expect(typeof clientApi.ModelPicker).toBe('function')
    expect(typeof clientApi.HarnessModelMark).toBe('function')
    expect(clientApi.effortLabel('high')).toBe(zh['effort.high'])
    expect(clientApi.effortLabel('custom-tier', 'Custom Tier')).toBe('Custom Tier')
  })
})
