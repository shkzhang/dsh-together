import { describe, expect, it, vi } from 'vitest'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import { installHarnessModels, executionReminder, executionSelection, isHarnessModelsTool } from '../src/harness-models.ts'
import { readRemoteBridgeSettings } from '../src/remote-bridge.ts'
import { isEffectfulTool } from '../src/tool-gate.ts'

vi.mock('../src/remote-bridge.ts', () => ({ readRemoteBridgeSettings: vi.fn() }))

const model = 'gpt-5.6-luna'
const native = 'deepseek-v4.1-flash'
function fixture() {
  const settings = { dshRemoteMode: 'native' as const, disabled: { claude: true }, modelAvailability: { codex: { disabled: false, [model]: true } } }
  vi.mocked(readRemoteBridgeSettings).mockReset().mockReturnValue(settings)
  const definitions = new Map<string, ToolDefinition>()
  const agent = { session: {}, model: { current: () => ({ provider: 'first', model: native, reasoningEffort: 'high' }) } }
  const host = {
    harnessIds: ['dsh', 'codex', 'claude'],
    getSessionSelection: vi.fn(async () => ({ harness: 'codex', mode: 'plan' })),
    listLocalHarnesses: vi.fn(async () => ['codex', 'claude']),
    getExternalModels: vi.fn(() => ({ name: 'Codex', defaultModel: model, models: [
      { id: 'disabled', name: 'Hidden' }, { id: model, name: 'GPT Test Luna', contextWindow: 10000,
        reasoningEfforts: [{ id: 'high' }, { id: 'low' }], defaultReasoningEffort: 'high',
        reasoningModelAliases: [{ id: 'disabled', effort: 'low' }] },
    ] })),
    restoreExternalCatalog: vi.fn(async () => {}),
  }
  const llm = {
    listProviders: () => [{ id: 'first' }, { id: 'second' }, { id: 'broken' }],
    listModels: vi.fn(async (provider: string) => {
      if (provider === 'broken') throw new Error('private upstream error')
      return [{ id: native, name: 'DeepSeek Flash', inputModalities: ['text'] }]
    }),
    resolveModelInfo: vi.fn(async () => ({ reasoning: { efforts: [], defaultEffort: 'high' }, context: { contextWindow: 5000 } })),
  }
  const tools = { get: (name: string) => definitions.get(name), register(tool: ToolDefinition) {
    definitions.set(tool.name, tool); return () => definitions.delete(tool.name)
  } }
  const ctx = { togetherHost: host, tools, get: (name: string) => name === 'llm' ? llm : name === 'tools' ? tools : undefined, logger: { warn: vi.fn() } }
  const unshare = vi.fn()
  const runtime = { registerAlwaysSharedTools: vi.fn(() => unshare), turnExecutionFor: vi.fn(() => undefined) }
  const install = () => installHarnessModels(ctx as never, runtime as never)
  const dispose = install()
  const tool = definitions.get('list_harness_models')!
  async function call(args: object, signal = new AbortController().signal) {
    const value = await tool.execute(args, { agent, signal } as never)
    const [block] = tool.output.render(args, value as never)
    if (block?.type !== 'text') throw new Error('expected JSON text')
    return JSON.parse(block.text)
  }
  return { host, agent, llm, call, runtime, dispose, unshare, definitions, tool, install, settings }
}

describe('list_harness_models', () => {
  it('shares a read-only tool without creating sessions or probing catalogs, and respects an existing registration', async () => {
    const f = fixture()
    expect(snapshotJsonValue(f.tool.parameters)).toBeDefined()
    expect(isEffectfulTool(f.tool.name)).toBe(false)
    expect(isHarnessModelsTool(f.tool)).toBe(true)
    expect(isHarnessModelsTool({ ...f.tool })).toBe(false)
    expect(f.runtime.registerAlwaysSharedTools.mock.calls[0]?.[0]).toEqual(['list_harness_models'])
    expect(await f.call({})).toEqual({ current: { harness: 'codex', mode: 'plan', model: null, reasoningEffort: null }, harnesses: ['dsh', 'codex'] })
    expect(f.llm.listModels).not.toHaveBeenCalled()
    expect(f.host.getExternalModels).not.toHaveBeenCalled()
    expect(f.host.restoreExternalCatalog).not.toHaveBeenCalled()
    f.install()()
    expect(f.definitions.get(f.tool.name)).toBe(f.tool)
    f.dispose()
    expect(f.unshare).toHaveBeenCalledOnce()
    expect(isHarnessModelsTool(f.tool)).toBe(false)
    expect(f.definitions.size).toBe(0)
  })

  it('uses the turn snapshot, not the native bridge route or a later picker selection', async () => {
    const f = fixture()
    const current = executionSelection({ harness: 'codex', model, effort: 'high', mode: 'plan' }, f.agent.model.current())
    f.runtime.turnExecutionFor.mockReturnValue(current)
    expect((await f.call({})).current).toEqual({ harness: 'codex', model, reasoningEffort: 'high', mode: 'plan' })
    expect(executionReminder(current, 'dt_list_harness_models')).toContain('dt_list_harness_models')
    expect(executionReminder(executionSelection({ harness: 'codex' }))).toContain('native default')
  })

  it('searches the restored catalog, filtering hidden models and their effort aliases', async () => {
    const f = fixture()
    f.host.getExternalModels.mockReturnValueOnce(undefined)
    const page = await f.call({ harness: 'codex', query: 'test LUNA' })
    expect(f.host.restoreExternalCatalog).toHaveBeenCalledWith('codex')
    expect(page).toMatchObject({ harness: 'codex', defaultModel: model, hasMore: false, models: [
      { id: model, name: 'GPT Test Luna', reasoningEfforts: ['high'], defaultReasoningEffort: 'high', contextWindow: 10000 },
    ] })
    expect(JSON.stringify(page)).not.toContain('disabled')
    expect(readRemoteBridgeSettings).toHaveBeenCalledOnce()
    expect((await f.call({ harness: 'codex', model })).models).toEqual(page.models)
    await expect(f.call({ harness: 'claude' })).rejects.toThrow(/available/)
    await expect(f.call({ harness: 'codex', provider: 'first' })).rejects.toThrow(/provider/)
    await expect(f.call({ model })).rejects.toThrow(/harness/)
    await expect(f.call({ harness: 'codex', query: 'GPT', model })).rejects.toThrow(/query/)
    await expect(f.call({ harness: 'codex', extra: true })).rejects.toThrow()
  })

  it('does not expose blocked defaults, fall back to another harness, or leak provider errors', async () => {
    const f = fixture()
    f.settings.modelAvailability.codex[model] = false
    expect(await f.call({ harness: 'codex' })).toMatchObject({ models: [], hasMore: false })
    expect(await f.call({ harness: 'codex' })).not.toHaveProperty('defaultModel')
    f.host.getExternalModels.mockReturnValue(undefined)
    f.host.restoreExternalCatalog.mockRejectedValue(new Error('private file name'))
    await expect(f.call({ harness: 'codex' })).rejects.toThrow(/Refresh/)
    await expect(f.call({ harness: 'codex', cursor: -1 })).rejects.toThrow()
    await expect(f.call({ harness: 'dsh', limit: 51 })).rejects.toThrow()
    expect(f.llm.listModels).not.toHaveBeenCalled()
    expect(f.host.restoreExternalCatalog).toHaveBeenCalledOnce()
  })

  it('returns the native row but not a provider failure when its metadata is unavailable', async () => {
    const f = fixture()
    f.llm.resolveModelInfo.mockRejectedValue(new Error('private provider failure'))
    const result = await f.call({ harness: 'dsh', provider: 'first', query: 'DEEPseek flash' })
    expect(result.models).toEqual([{ id: native, name: 'DeepSeek Flash', provider: 'first', detailsUnavailable: true }])
    expect(f.llm.listModels).toHaveBeenCalledTimes(1)
    expect((await f.call({ harness: 'codex', query: 'gpt56luna' })).models[0].id).toBe(model)
    expect((await f.call({ harness: 'codex', model: 'unknown' })).models).toEqual([])
  })

  it('pages duplicate native ids by provider, resolves only the requested details and redacts failures', async () => {
    const f = fixture()
    f.host.getSessionSelection.mockResolvedValue({ harness: 'dsh', mode: 'default' })
    expect((await f.call({})).current).toMatchObject({ harness: 'dsh', provider: 'first', model: native, reasoningEffort: 'high' })
    const page = await f.call({ harness: 'dsh', limit: 1 })
    expect(page).toMatchObject({ models: [{ id: native, provider: 'first' }], nextCursor: 1, hasMore: true, unavailableProviders: ['broken'] })
    expect(JSON.stringify(page)).not.toContain('private upstream error')
    expect(f.llm.resolveModelInfo).not.toHaveBeenCalled()
    expect((await f.call({ harness: 'dsh', cursor: 1 })).models[0].provider).toBe('second')
    const match = await f.call({ harness: 'dsh', provider: 'second', model: native })
    expect(match.models).toMatchObject([{ id: native, provider: 'second', reasoningEfforts: ['high'], defaultReasoningEffort: 'high', contextWindow: 5000 }])
    expect(f.llm.resolveModelInfo).toHaveBeenCalledOnce()
    await expect(f.call({ harness: 'dsh', provider: 'bogus' })).rejects.toThrow(/provider/)
    await expect(f.call({}, AbortSignal.abort())).rejects.toThrow()
  })
})
