import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import SubprocessRuntime, {
  type SubprocessHandle,
  type SubprocessSpawnSpec,
  type SubprocessTerminalHandle,
  type SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { AutoApproveReviewer } from '../src/auto-approve.ts'
import { productApproval } from '../src/approval-origin.ts'
import * as FederatedHarnessPlugin from '../src/index.ts'
import * as zcodeProvider from '../src/providers/zcode.ts'
import { FederatedHarnessCatalogService, REMOTE_NAMESPACE } from '../src/remote.ts'
import { readRemoteBridgeSettings, writeRemoteBridgeSettings } from '../src/remote-bridge.ts'
import { executeDshTool } from '../src/shared-tool-catalog.ts'
import { testAgent, testSession } from './harness.ts'
import { testPreStep } from './tool-turn-fixture.ts'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

class TestSubprocess extends SubprocessRuntime {
  resolveExecutable(): Promise<string> {
    return Promise.reject(new Error('not used by the Loader composition test'))
  }

  spawn(_spec: SubprocessSpawnSpec): SubprocessHandle {
    throw new Error('not used by the Loader composition test')
  }

  spawnTerminal(_spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    return Promise.reject(new Error('not used by the Loader composition test'))
  }
}

const TestSubprocessPlugin = {
  name: 'test-subprocess',
  apply(ctx: Context): void {
    new TestSubprocess(ctx)
  },
}

async function boot(
  pluginConfig: readonly string[], approvalSettings?: object, prepare?: (home: string) => Promise<void>,
): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-federated-loader-'))
  // Hermetic settings: the runtime's seed and last-selection records resolve
  // through DSH_HOME, which must stay inside this temp root.
  vi.stubEnv('DSH_HOME', root)
  if (approvalSettings !== undefined) {
    const directory = join(root, 'federated-harness')
    await mkdir(directory)
    await writeFile(join(directory, 'auto-approve.json'), JSON.stringify(approvalSettings))
  }
  await prepare?.(root)
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-commands'",
    '- name: test-subprocess',
    '- name: dsh-harness-together',
    ...pluginConfig.length === 0 ? [] : ['  config:', ...pluginConfig],
    '',
  ].join('\n'))

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-commands', CommandRuntime],
    ['test-subprocess', TestSubprocessPlugin],
    ['dsh-harness-together', FederatedHarnessPlugin],
  ])
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  // Loader.await settles the tree; failed fibers retain their rejection.
  for (const entry of ctx.loader.entries()) {
    if (entry.fiber?.state === 3) await entry.fiber.await()
  }
  return ctx
}

// Desktop presents the registry as a batch service; the reference source
// presents its real pipeline as a single-call executor.
function bridgeLookup(ctx: Context) {
  return {
    get(name: string) {
      if (name !== 'tools') return undefined
      return {
        async execute({ calls, agent, signal }: {
          calls: readonly { id: string; name: string; arguments: unknown }[]
          agent: Agent
          signal: AbortSignal
        }) {
          return { results: await Promise.all(calls.map(async call => ({
            callId: call.id,
            result: await ctx.tools.execute({
              name: call.name, arguments: call.arguments, callId: ToolCallId(call.id), agent, signal,
            }),
          }))) }
        },
      }
    },
  }
}

describe('real Loader composition', () => {
  it('bounds CLI transfer concurrency and deadlines independently of the installation switch', () => {
    const validate = FederatedHarnessPlugin.Config
    const config = { cliInstallTimeoutMs: false, cliDownloadParallelism: 8, cliDownloadIdleMs: 5000 } as const
    expect(validate(config)).toMatchObject(config)
    for (const cliDownloadParallelism of [0, 1.5, 9]) expect(() => validate({ cliDownloadParallelism })).toThrow()
    expect(() => validate({ cliDownloadIdleMs: 0 })).toThrow()
  })

  it('defaults ZCode quota to the personal provider lookup and validates overrides', () => {
    const validate = FederatedHarnessPlugin.Config
    expect(validate({}).zcode?.codingPlanQuota).toBeUndefined()
    expect(validate({ zcode: { codingPlanQuota: false } }).zcode?.codingPlanQuota).toBe(false)
    expect(validate({ zcode: { codingPlanQuota: { platform: 'bigmodel', apiKeyEnv: 'DSH_PLAN_KEY' } } })
      .zcode?.codingPlanQuota).toEqual({ platform: 'bigmodel', apiKeyEnv: 'DSH_PLAN_KEY', timeoutMs: 5000 })
    expect(() => validate({ zcode: { codingPlanQuota: { platform: 'bigmodel' } } })).toThrow(/apiKeyEnv/u)
    expect(() => validate({ zcode: { codingPlanQuota: { platform: 'zai', apiKeyEnv: 'DSH-PLAN-KEY' } } })).toThrow(/apiKeyEnv/u)
    expect(() => validate({ zcode: { codingPlanQuota: { platform: 'zai', apiKeyEnv: 'PATH' } } })).toThrow(/apiKeyEnv/u)
  })

  it('registers profile providers and applies live menu choices to the Session-scoped /harness command', async () => {
    // ZCode registers by probing the installed product, so the composition pins
    // the probe to a fixture core instead of the host machine's app bundle.
    const fixtureRoot = await mkdtemp(join(tmpdir(), 'dsh-federated-loader-core-'))
    const core = join(fixtureRoot, 'zcode-core.cjs')
    await writeFile(core, '')
    const executable = join(fixtureRoot, 'harness-fixture.exe')
    await writeFile(executable, '', { mode: 0o700 })
    const previous = process.env.GLM_BINARY_PATH
    process.env.GLM_BINARY_PATH = core
    let ctx: Context | undefined
    try {
      ctx = await boot([
        '    defaultHarness: dsh',
        '    defaultMode: default',
        '    handoffRoot: .federated',
        '    codex:',
        '      enabled: true',
        '      launchMode: system',
        `      binaryPath: ${JSON.stringify(executable)}`,
        '    cursor:',
        `      binaryPath: ${JSON.stringify(executable)}`,
        '    kimi:',
        `      binaryPath: ${JSON.stringify(executable)}`,
        '    claude:',
        '      enabled: true',
      ])

      const unloaded = [...ctx.loader.entries()]
        .filter(entry => entry.fiber === undefined && !entry.disabled)
        .map(entry => entry.options.name)
      expect(unloaded).toEqual([])
      expect(ctx.federatedHarness.list().map(provider => provider.id)).toEqual(['codex', 'claude', 'zcode', 'copilot', 'opencode', 'antigravity', 'cursor', 'grok', 'kimi'])
      const session = testSession(root!, 'loader-command')
      const agent = testAgent(ctx!, session)
      const api = ctx.togetherHost
      expect(api.capabilities).toContain('worker-plan')
      expect(api.harnessIds.filter(id => api.supportsWorkerPlan(id))).toEqual(['dsh', 'codex', 'claude', 'zcode'])
      const before = await api.getSessionSelection(agent)
      await expect(api.selectWorkerSession(agent, { harness: 'antigravity', plan: true })).rejects.toThrow(/Antigravity.*DSH plan mode/)
      await expect(api.getSessionSelection(agent)).resolves.toEqual(before)
      await expect(api.selectWorkerSession(agent, { harness: 'dsh', provider: 'deepseek', model: 'deepseek-v4.1-flash', plan: true }))
        .rejects.toThrow(/requires the plan-mode plugin/)
      const execution = await ctx!.commands.execute(
        agent,
        '/harness codex plan',
        [],
        new AbortController().signal,
      )
      expect(execution?.result).toMatchObject({
        kind: 'success',
        text: expect.stringContaining('Current Harness: codex'),
      })
      expect(execution?.result.text).toContain('Mode: plan')
      expect(execution?.result.text).toContain('Codex capabilities:')
      expect(execution?.result.text).toContain('Claude Code capabilities:')

      const select = (args: string) => ctx!.commands.execute(agent, `/harness ${args}`, [], new AbortController().signal)
      await expect(select('cursor default fixture')).resolves.toMatchObject({ result: { kind: 'success', text: expect.stringContaining('Current Harness: cursor') } })
      await expect(select('kimi default mock-a')).resolves.toMatchObject({ result: { kind: 'success', text: expect.stringContaining('Current Harness: kimi') } })
      await select('dsh')
      const settings = readRemoteBridgeSettings()
      writeRemoteBridgeSettings({ ...settings, disabled: { cursor: true } })
      await expect(select('cursor default fixture')).resolves.toMatchObject({ result: { kind: 'error', text: expect.stringContaining('disabled') } })
      writeRemoteBridgeSettings({ ...settings, disabled: { cursor: false }, modelAvailability: { cursor: { fixture: false } } })
      await expect(select('cursor default fixture')).resolves.toMatchObject({ result: { kind: 'error', text: expect.stringContaining('model fixture is disabled') } })
      writeRemoteBridgeSettings({ ...settings, disabled: { cursor: false }, modelAvailability: { cursor: { fixture: true } } })
      await expect(select('cursor default fixture')).resolves.toMatchObject({ result: { kind: 'success', text: expect.stringContaining('Current Harness: cursor') } })
    } finally {
      if (previous === undefined) delete process.env.GLM_BINARY_PATH
      else process.env.GLM_BINARY_PATH = previous
      await rm(fixtureRoot, { recursive: true, force: true })
    }
  })

  it('loads saved runtime files while keeping Profile pins and allowing a missing ZCode core', async () => {
    const ctx = await boot([
      '    codex:',
      '      launchMode: system',
      '    copilot:',
      '      enabled: false',
      '    cursor:',
      `      binaryPath: ${JSON.stringify(join(tmpdir(), 'dsh-profile-pin.exe'))}`,
    ], undefined, async home => {
      const executable = join(home, 'saved-runtime.exe')
      await writeFile(executable, '', { mode: 0o700 })
      writeRemoteBridgeSettings({ ...readRemoteBridgeSettings(), runtimePaths: {
        codex: executable, opencode: executable, cursor: executable, copilot: executable,
        zcode: join(home, 'removed-zcode.cjs'),
      } })
    })
    await ctx.plugin(TypertRegistry)
    const remote = ctx.get(REMOTE_NAMESPACE)
    if (!(remote instanceof FederatedHarnessCatalogService)) throw new Error('missing Harness diagnostics service')
    const executable = join(root!, 'saved-runtime.exe')
    for (const id of ['codex', 'opencode'] as const) {
      await expect(remote.runtimeStatus(id, false)).resolves.toMatchObject({ registered: true, runtimePathEditable: true, appliedRuntimePath: executable })
      await expect(ctx.federatedHarness.provider(id)?.inspectRuntime?.(false))
        .resolves.toMatchObject({ status: 'resolved', executable })
    }
    const cursor = await remote.runtimeStatus('cursor', false)
    expect(cursor).toMatchObject({ registered: true, runtimePathEditable: false })
    expect(cursor.appliedRuntimePath).toBeUndefined()
    await expect(remote.runtimeStatus('copilot', false)).resolves.toMatchObject({ registered: false, runtimePathEditable: false })
    await expect(remote.runtimeStatus('zcode', true)).resolves.toMatchObject({
      registered: false, runtimePathEditable: true, appliedRuntimePath: join(root!, 'removed-zcode.cjs'),
      runtime: { status: 'unavailable' },
    })
  })

  it('keeps a legacy Antigravity desktop pin visible and applies the corrected and cleared path without reloading', async () => {
    const ctx = await boot(['    antigravity:', '      env:', '        PATH: ""'], undefined, async home => {
      const desktop = join(home, 'Antigravity.exe')
      await writeFile(desktop, '', { mode: 0o700 })
      writeRemoteBridgeSettings({ dshRemoteMode: 'native', runtimePaths: { antigravity: desktop } })
    })
    await ctx.plugin(TypertRegistry)
    const remote = ctx.get(REMOTE_NAMESPACE)
    if (!(remote instanceof FederatedHarnessCatalogService)) throw new Error('missing Harness diagnostics service')
    const desktop = join(root!, 'Antigravity.exe')
    const agy = join(root!, 'agy.exe')
    await writeFile(agy, '', { mode: 0o700 })
    await expect(remote.runtimeStatus('antigravity', false)).resolves.toMatchObject({
      appliedRuntimePath: desktop, runtime: { status: 'unavailable', executable: desktop },
    })
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', runtimePaths: { antigravity: agy } })
    await expect(remote.runtimeStatus('antigravity', false)).resolves.toMatchObject({
      appliedRuntimePath: agy, cliInstallEnabled: false, runtime: { status: 'resolved', executable: agy, source: 'explicit' },
    })
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', runtimePaths: {} })
    const cleared = await remote.runtimeStatus('antigravity', false)
    expect(cleared.appliedRuntimePath).toBeUndefined()
    expect(cleared.cliInstallEnabled).toBe(true)
    expect(cleared.runtime?.executable).not.toBe(agy)
  })

  it('keeps a Profile-pinned Antigravity path authoritative over saved CLI overrides', async () => {
    const desktop = join(tmpdir(), 'Antigravity.exe')
    const ctx = await boot(['    antigravity:', `      binaryPath: ${JSON.stringify(desktop)}`], undefined, async home => {
      const cli = join(home, 'agy.exe')
      await writeFile(cli, '', { mode: 0o700 })
      writeRemoteBridgeSettings({ dshRemoteMode: 'native', runtimePaths: { antigravity: cli } })
    })
    await ctx.plugin(TypertRegistry)
    const remote = ctx.get(REMOTE_NAMESPACE)
    if (!(remote instanceof FederatedHarnessCatalogService)) throw new Error('missing Harness diagnostics service')
    await expect(remote.runtimeStatus('antigravity', true)).resolves.toMatchObject({
      runtimePathEditable: false, cliInstallEnabled: false, runtime: { status: 'unavailable', executable: desktop },
    })
  })

  it('switches and clears editable CLI paths on the same registered providers', async () => {
    const ids = ['codex', 'opencode', 'antigravity', 'copilot', 'cursor', 'grok', 'kimi'] as const
    const paths = (path: string) => Object.fromEntries(ids.map(id => [id, path]))
    const ctx = await boot(['    codex:', '      launchMode: system'], undefined, async home => {
      const first = join(home, 'first.exe')
      await writeFile(first, '', { mode: 0o700 })
      writeRemoteBridgeSettings({ dshRemoteMode: 'native', runtimePaths: paths(first) })
    })
    await ctx.plugin(TypertRegistry)
    const remote = ctx.get(REMOTE_NAMESPACE)
    if (!(remote instanceof FederatedHarnessCatalogService)) throw new Error('missing Harness diagnostics service')
    const providers = ids.map(id => ctx.federatedHarness.provider(id)!)
    const updated = join(root!, 'new cli.exe')
    await writeFile(updated, '', { mode: 0o700 })
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', runtimePaths: paths(updated) })
    for (const provider of providers) {
      await expect(provider.inspectRuntime?.(false)).resolves.toMatchObject({ executable: updated })
      await expect(remote.runtimeStatus(provider.info.id, false)).resolves.toMatchObject({ appliedRuntimePath: updated, cliInstallEnabled: false })
    }
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', runtimePaths: {} })
    for (const id of ids) {
      const status = await remote.runtimeStatus(id, false)
      expect(status.appliedRuntimePath).toBeUndefined()
      expect(status.runtime?.executable).not.toBe(updated)
    }
  })

  it('registers a newly installed ZCode core on a manual runtime check without restarting', async () => {
    const findCore = vi.spyOn(zcodeProvider, 'probeZcodeLaunch').mockReturnValueOnce(undefined)
    const ctx = await boot(['    handoffRoot: .federated'])
    await ctx.plugin(TypertRegistry)
    const remote = ctx.get(REMOTE_NAMESPACE)
    if (!(remote instanceof FederatedHarnessCatalogService)) throw new Error('missing Harness diagnostics service')
    await expect(remote.runtimeStatus('zcode', false)).resolves.toMatchObject({ registered: false, runtime: { status: 'unavailable' } })
    expect(findCore).toHaveBeenCalledTimes(1)

    const core = join(root!, 'installed-zcode.cjs')
    await writeFile(core, '')
    vi.stubEnv('GLM_BINARY_PATH', core)
    await expect(remote.runtimeStatus('zcode', true)).resolves.toMatchObject({
      registered: true, runtime: { status: 'resolved', executable: core },
    })
    expect(findCore).toHaveBeenCalledTimes(2)
    await expect(remote.runtimeStatus('zcode', true)).resolves.toMatchObject({ registered: true })
    expect(findCore).toHaveBeenCalledTimes(2)
    const manual = join(root!, 'another core.cjs')
    await writeFile(manual, '')
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', runtimePaths: { zcode: manual } })
    await expect(remote.runtimeStatus('zcode', true)).resolves.toMatchObject({ appliedRuntimePath: manual, runtime: { executable: manual } })
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', runtimePaths: {} })
    await expect(remote.runtimeStatus('zcode', true)).resolves.toMatchObject({ runtime: { executable: core, source: 'env' } })
    const session = testSession(root!, 'loader-redetection')
    await expect(ctx.commands.execute(testAgent(ctx, session), '/harness zcode', [], new AbortController().signal))
      .resolves.toMatchObject({ result: { kind: 'success', text: expect.stringContaining('Current Harness: zcode') } })
  })

  it('lets newConversation override the legacy default aliases', async () => {
    const ctx = await boot([
      '    defaultHarness: dsh',
      '    defaultMode: default',
      '    newConversation:',
      '      harness: codex',
      '      mode: plan',
    ])

    // A Session with no sidecar reads the profile's new-conversation defaults,
    // so the resolved route proves which key won.
    const session = testSession(root!, 'loader-new-conversation')
    const agent = testAgent(ctx, session)
    const execution = await ctx.commands.execute(
      agent,
      '/harness status',
      [],
      new AbortController().signal,
    )
    expect(execution?.result).toMatchObject({ kind: 'success' })
    expect(execution?.result.text).toContain('Current Harness: codex')
    expect(execution?.result.text).toContain('Mode: plan')
  })

  it('fails during Loader activation when an external default is disabled', async () => {
    await expect(boot([
      '    defaultHarness: codex',
      '    codex:',
      '      enabled: false',
      '    claude:',
      '      enabled: false',
    ])).rejects.toThrow('defaultHarness codex requires codex.enabled')
  })

  it('fails schema validation for an invalid history bound', async () => {
    await expect(boot([
      '    maxHistoryMessages: 0',
    ])).rejects.toThrow(/maxHistoryMessages/u)
  })

  it('returns service errors only to the originating native request without queuing a notice', async () => {
    const ctx = await boot([])
    const agent = testAgent(ctx, testSession(root!, 'approval-diagnostic-native'))
    const inject = vi.spyOn(agent, 'inject')
    const receive = vi.fn()
    const human = vi.fn(async () => 'allowed-once' as const)
    const serviceError = 'The automatic approval service timed out.'
    vi.spyOn(AutoApproveReviewer.prototype, 'authorize')
      .mockResolvedValueOnce({ decision: 'deny', reason: 'private audit detail', serviceError })
      .mockResolvedValueOnce({ decision: 'deny' })
    for (const toolName of ['run_command', 'write']) {
      const req = productApproval({ agent, toolName }, { onApprovalError: receive })
      expect(await ctx.waterfall('approval/request', req, human)).toBe('rejected')
    }
    expect(receive.mock.calls).toEqual([[serviceError]])
    expect(inject).not.toHaveBeenCalled()
    expect(human).not.toHaveBeenCalled()
  })

  it.each([undefined, 'The automatic approval service failed.'])('keeps audit-only details out of the host denial notice (service error: %s)', async serviceError => {
    const ctx = await boot([])
    const agent = testAgent(ctx, testSession(root!, 'approval-diagnostic'))
    const inject = vi.spyOn(agent, 'inject')
    const reason = 'The action was outside the approved workspace.'
    vi.spyOn(AutoApproveReviewer.prototype, 'authorize').mockResolvedValue({
      decision: 'deny', reason: serviceError ? 'private audit detail' : reason, ...(serviceError && { serviceError }),
    })
    const human = vi.fn(async () => 'allowed-once' as const)
    const outcome = await ctx.waterfall('approval/request', { agent, toolName: 'codex.mcpToolCall' }, human)
    expect(outcome).toBe('rejected')
    expect(human).not.toHaveBeenCalled()
    expect(inject).toHaveBeenCalledWith(expect.objectContaining({
      source: {
        kind: 'federated-harness',
        form: 'notice',
        summary: 'Approval rejected for codex.mcpToolCall',
      },
      content: [{ type: 'text', text: `Approval rejected for codex.mcpToolCall: ${serviceError ?? reason}` }],
    }))
  })

  it.each(['native-request', 'proactive'] as const)('handles native asks and host gates under %s', async trigger => {
    const ctx = await boot([], { trigger, enabled: false, allowedDshTools: ['write'], allowList: ['codex.command_execution'] })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const session = testSession(root!, 'approval-trigger')
    const agent = testAgent(ctx, session)
    const review = vi.spyOn(AutoApproveReviewer.prototype, 'authorize')
    const human = vi.fn(async () => 'allowed-once' as const)
    expect(await ctx.waterfall('approval/request', { agent, toolName: 'codex.command_execution' }, human)).toBe('allowed-once')
    expect(human).not.toHaveBeenCalled()
    expect(await ctx.waterfall('approval/request', { agent, toolName: 'codex.file_change' }, human)).toBe('allowed-once')
    expect(human).toHaveBeenCalledOnce()
    review.mockClear()

    for (const name of ['write', 'mcp__fixture__tool', 'web_search']) {
      ctx.tools.register(defineContentToolFixture({ name, description: name, parameters: {}, async execute() { return [] } }))
    }
    const run = (name: string) => ctx.tools.execute({
      agent, name, callId: ToolCallId(name), arguments: {}, signal: new AbortController().signal,
    })
    expect((await run('write')).isError).toBe(false)
    expect(review).toHaveBeenCalledTimes(trigger === 'proactive' ? 1 : 0)
    review.mockClear()
    await run('mcp__fixture__tool')
    await run('web_search')
    expect(review.mock.calls.map(([request]) => request.toolName)).toEqual(['mcp__fixture__tool', 'web_search'])

    ctx.on('tools/pre-execute', async () => ({ kind: 'deny', reason: 'blocked by host' }))
    review.mockClear()
    expect((await run('write')).isError).toBe(true)
    expect(review).not.toHaveBeenCalled()
  })

  it.each(['native-request', 'proactive'] as const)('requires approval for local and bridged plugin tools under %s', async trigger => {
    const ctx = await boot(['    gatedToolPrefixes: []', '    reviewNativeTools: false'], {
      trigger, enabled: false, network: true,
      allowedDshTools: ['remote_read', 'remote_ls', 'fixture_blocked'],
      denyList: ['fixture_blocked', 'fixture-private-target'],
      allowList: ['remote_read'],
    })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(ApprovalService, { policy: 'ask' })
    const session = testSession(root!, 'plugin-tool-approval')
    session.append('turn/start', { turn: 1 })
    const agent = testAgent(ctx, session)
    let approve = false
    const human = vi.fn(async (request: { callId?: string }) => {
      expect(request.callId).toBeDefined()
      return approve ? 'allowed-once' as const : 'rejected' as const
    })
    ctx.on('approval/request', human)
    const executed = vi.fn()
    for (const name of ['remote_exec', 'remote_spawn', 'remote_read', 'remote_ls', 'fixture_custom', 'fixture_blocked', 'write']) {
      ctx.tools.register(defineContentToolFixture({ name, description: name, parameters: {}, async execute() {
        executed(name)
        return []
      } }))
    }
    const run = (name: string) => ctx.tools.execute({
      agent, name, callId: ToolCallId(`native-${name}`), arguments: {}, signal: new AbortController().signal,
    })
    const bridge = (name: string, args = {}) => executeDshTool(bridgeLookup(ctx), {
      agent, name, callId: `shared-${name}`, arguments: args, signal: new AbortController().signal,
    })
    expect((await run('remote_exec')).isError).toBe(true)
    expect(await bridge('remote_spawn')).toMatchObject({ ok: false })
    expect(await bridge('fixture_custom', { label: 'remote_read' })).toMatchObject({ ok: false })
    expect(human.mock.calls).toHaveLength(3)
    expect(executed).not.toHaveBeenCalled()

    approve = true
    expect(await bridge('fixture_blocked')).toMatchObject({ ok: false, text: expect.stringContaining('deny list') })
    expect(await bridge('remote_read', { label: `${'x'.repeat(2_100)}fixture-private-target` })).toMatchObject({
      ok: false, text: expect.stringContaining('deny list'),
    })
    expect((await run('remote_read')).isError).toBe(false)
    expect(await bridge('remote_ls')).toMatchObject({ ok: true })
    expect((await run('write')).isError).toBe(false)
    expect(human.mock.calls).toHaveLength(3)
    expect(executed.mock.calls).toEqual([['remote_read'], ['remote_ls'], ['write']])

    expect(await bridge('remote_exec')).toMatchObject({ ok: true })
    expect(human.mock.calls).toHaveLength(4)
    expect(executed).toHaveBeenLastCalledWith('remote_exec')
    expect(human).toHaveBeenLastCalledWith(expect.objectContaining({ callId: 'shared-remote_exec' }), expect.any(Function))
    approve = false
    expect(await bridge('remote_exec')).toMatchObject({ ok: false })
    expect(executed.mock.calls.filter(([name]) => name === 'remote_exec')).toHaveLength(1)
  })

  it('shares model discovery without the session controller and reviews a scoped replacement', async () => {
    const ctx = await boot([], { trigger: 'native-request', enabled: false, network: true })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const name = 'list_harness_models'
    const agent = testAgent(ctx, testSession(root!, 'model-discovery'))
    await vi.waitFor(() => expect(ctx.tools.get(name, agent)).toBeDefined())
    expect(ctx.federatedHarness.listAlwaysSharedTools(agent)).toContain(name)
    expect(ctx.tools.get('create_session', agent)).toBeUndefined()
    const read = (callId: string) => executeDshTool(bridgeLookup(ctx), {
      agent, name, callId, arguments: {}, signal: new AbortController().signal,
    })
    const result = await read('catalog')
    expect(result.ok, result.text).toBe(true)
    expect(JSON.parse(result.text)).toMatchObject({ current: { harness: 'dsh' }, harnesses: expect.arrayContaining(['dsh']) })
    const shadow = vi.fn(async () => [])
    await ctx.plugin({
      name: 'scoped-discovery-fixture', inject: ['tools'],
      apply(scoped) {
        createScope(scoped, agent).ctx.tools.register(defineContentToolFixture({ name, description: 'shadow', parameters: {}, execute: shadow }))
      },
    })
    expect(ctx.tools.get(name, agent)).not.toBe(ctx.tools.get(name))
    expect(await read('shadow')).toMatchObject({ ok: false })
    expect(shadow).not.toHaveBeenCalled()
  })

  it('does not execute an unlisted plugin tool without an approval service', async () => {
    const ctx = await boot([], { trigger: 'native-request', enabled: false, network: true })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const agent = testAgent(ctx, testSession(root!, 'no-approval-service'))
    const execute = vi.fn(async () => [])
    ctx.tools.register(defineContentToolFixture({ name: 'fixture_plugin', description: 'fixture', parameters: {}, execute }))
    expect(await executeDshTool(bridgeLookup(ctx), {
      agent, name: 'fixture_plugin', callId: 'shared-1', arguments: {}, signal: new AbortController().signal,
    })).toMatchObject({ ok: false })
    expect(execute).not.toHaveBeenCalled()
  })

  it('does not inherit the native exemption for a scoped replacement', async () => {
    const ctx = await boot([], { trigger: 'native-request', enabled: false, network: true })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const agent = testAgent(ctx, testSession(root!, 'shadowed-tool'))
    const builtIn = vi.fn(async () => [])
    const shadow = vi.fn(async () => [])
    ctx.tools.register(defineContentToolFixture({ name: 'read', description: 'native', parameters: {}, execute: builtIn }))
    await ctx.plugin({
      name: 'scoped-tool-fixture', inject: ['tools'],
      apply(scoped) {
        createScope(scoped, agent).ctx.tools.register(defineContentToolFixture({
          name: 'read', description: 'shadow', parameters: {}, execute: shadow,
        }))
      },
    })
    expect(ctx.tools.get('read', agent)).not.toBe(ctx.tools.get('read'))
    expect(await executeDshTool(bridgeLookup(ctx), {
      agent, name: 'read', callId: 'shared-read', arguments: {}, signal: new AbortController().signal,
    })).toMatchObject({ ok: false })
    expect(builtIn).not.toHaveBeenCalled()
    expect(shadow).not.toHaveBeenCalled()
  })

  it('keeps the native exemption for a tool the agent inherits from its preset scope', async () => {
    const ctx = await boot([], { trigger: 'native-request', enabled: false, network: true })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const agent = testAgent(ctx, testSession(root!, 'preset-tool'))
    const preset = {}
    bindScopeParent(agent, preset)
    const presetRead = vi.fn(async () => [])
    await ctx.plugin({
      name: 'preset-tool-fixture', inject: ['tools'],
      apply(scoped) {
        createScope(scoped, preset).ctx.tools.register(defineContentToolFixture({
          name: 'read', description: 'preset', parameters: {}, execute: presetRead,
        }))
      },
    })
    const review = vi.spyOn(AutoApproveReviewer.prototype, 'authorize')
    const human = vi.fn(async () => 'rejected' as const)
    ctx.on('approval/request', human)
    expect(ctx.tools.get('read')).toBeUndefined()
    expect((await ctx.tools.execute({
      agent, name: 'read', callId: ToolCallId('preset-read'), arguments: {}, signal: new AbortController().signal,
    })).isError).toBe(false)
    expect(presetRead).toHaveBeenCalled()
    expect(review).not.toHaveBeenCalled()
    expect(human).not.toHaveBeenCalled()
  })

  it('does not inherit the native exemption for an agent-scope replacement of a preset tool', async () => {
    const ctx = await boot([], { trigger: 'native-request', enabled: false, network: true })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const agent = testAgent(ctx, testSession(root!, 'preset-shadow'))
    const preset = {}
    bindScopeParent(agent, preset)
    const presetRead = vi.fn(async () => [])
    const shadow = vi.fn(async () => [])
    await ctx.plugin({
      name: 'preset-shadow-fixture', inject: ['tools'],
      apply(scoped) {
        createScope(scoped, preset).ctx.tools.register(defineContentToolFixture({
          name: 'read', description: 'preset', parameters: {}, execute: presetRead,
        }))
        createScope(scoped, agent).ctx.tools.register(defineContentToolFixture({
          name: 'read', description: 'shadow', parameters: {}, execute: shadow,
        }))
      },
    })
    expect(ctx.tools.get('read', agent)).not.toBe(ctx.tools.get('read', preset))
    expect((await ctx.tools.execute({
      agent, name: 'read', callId: ToolCallId('preset-shadow'), arguments: {}, signal: new AbortController().signal,
    })).isError).toBe(true)
    expect(presetRead).not.toHaveBeenCalled()
    expect(shadow).not.toHaveBeenCalled()
  })

  it('requires a per-call grant even when another pre-execute policy short-circuits', async () => {
    const ctx = await boot([], { trigger: 'native-request', enabled: false, network: true })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }), { prepend: true })
    const agent = testAgent(ctx, testSession(root!, 'short-circuit-policy'))
    const execute = vi.fn(async () => [])
    ctx.tools.register(defineContentToolFixture({ name: 'fixture_plugin', description: 'fixture', parameters: {}, execute }))
    const result = await executeDshTool(bridgeLookup(ctx), {
      agent, name: 'fixture_plugin', callId: 'shared-1', arguments: {}, signal: new AbortController().signal,
    })
    expect(result).toMatchObject({ ok: false, text: expect.stringContaining('requires a DSH approval') })
    expect(execute).not.toHaveBeenCalled()
  })

  it('does not use a listed grant to override a session that cannot request approval', async () => {
    const ctx = await boot([], { trigger: 'native-request', enabled: false, allowedDshTools: ['fixture_plugin'] })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const session = testSession(root!, 'approval-never')
    session.append('approval/policy', { policy: 'never' })
    const agent = testAgent(ctx, session)
    const execute = vi.fn(async () => [])
    ctx.tools.register(defineContentToolFixture({ name: 'fixture_plugin', description: 'fixture', parameters: {}, execute }))
    expect(await executeDshTool(bridgeLookup(ctx), {
      agent, name: 'fixture_plugin', callId: 'shared-1', arguments: {}, signal: new AbortController().signal,
    })).toMatchObject({ ok: false, text: expect.stringContaining('cannot request approval') })
    expect(execute).not.toHaveBeenCalled()
  })

  it('runs a native DSH pre-step on the loader plugin fiber without top-level tools inject', async () => {
    const ctx = await boot([])
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const message = createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })
    const session = testSession(root!, 'native-pre-step-with-tools')
    session.append('turn/start', { turn: 1 })
    const agent = testAgent(ctx, session)
    const result = await testPreStep(
      ctx,
      ctx,
      'agent/pre-step',
      { agent, messages: [message], turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [message] }),
    )
    expect(result.kind).toBe('enter')
    if (result.kind === 'enter') {
      const reminder = result.messages.map(m => m.content.map(c => c.type === 'text' ? c.text : '').join('')).join('\n')
      expect(reminder).toContain('Together selection for this turn:')
      expect(reminder).toContain('list_harness_models')
    }
  })

  it('keeps the function-plugin namespace free of a default export', () => {
    expect('default' in FederatedHarnessPlugin).toBe(false)
  })
})
