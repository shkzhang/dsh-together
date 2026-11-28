import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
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
import * as FederatedHarnessPlugin from '../src/index.ts'
import { readRemoteBridgeSettings, writeRemoteBridgeSettings } from '../src/remote-bridge.ts'
import { executeDshTool } from '../src/shared-tool-catalog.ts'
import { testAgent, testSession } from './harness.ts'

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

async function boot(pluginConfig: readonly string[], approvalSettings?: object): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-federated-loader-'))
  // Hermetic settings: the runtime's seed and last-selection records resolve
  // through DSH_HOME, which must stay inside this temp root.
  vi.stubEnv('DSH_HOME', root)
  if (approvalSettings !== undefined) {
    const directory = join(root, 'federated-harness')
    await mkdir(directory)
    await writeFile(join(directory, 'auto-approve.json'), JSON.stringify(approvalSettings))
  }
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-commands'",
    '- name: test-subprocess',
    '- name: dsh-federated-harness',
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
    ['dsh-federated-harness', FederatedHarnessPlugin],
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
  it('registers profile providers and applies live menu choices to the Session-scoped /harness command', async () => {
    // ZCode registers by probing the installed product, so the composition pins
    // the probe to a fixture core instead of the host machine's app bundle.
    const fixtureRoot = await mkdtemp(join(tmpdir(), 'dsh-federated-loader-core-'))
    const core = join(fixtureRoot, 'zcode-core.cjs')
    await writeFile(core, '')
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
        '    claude:',
        '      enabled: true',
      ])

      const unloaded = [...ctx.loader.entries()]
        .filter(entry => entry.fiber === undefined && !entry.disabled)
        .map(entry => entry.options.name)
      expect(unloaded).toEqual([])
      expect(ctx.federatedHarness.list().map(provider => provider.id)).toEqual(['codex', 'claude', 'zcode', 'copilot', 'opencode', 'antigravity', 'cursor', 'grok'])
    } finally {
      if (previous === undefined) delete process.env.GLM_BINARY_PATH
      else process.env.GLM_BINARY_PATH = previous
      await rm(fixtureRoot, { recursive: true, force: true })
    }

    const session = testSession(root!, 'loader-command')
    const agent = testAgent(ctx!, session)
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
    await expect(select('cursor default fixture')).resolves.toMatchObject({ result: { kind: 'error', text: expect.stringContaining('disabled') } })
    const settings = readRemoteBridgeSettings()
    writeRemoteBridgeSettings({ ...settings, disabled: { cursor: false }, modelAvailability: { cursor: { fixture: false } } })
    await expect(select('cursor default fixture')).resolves.toMatchObject({ result: { kind: 'error', text: expect.stringContaining('model fixture is disabled') } })
    writeRemoteBridgeSettings({ ...settings, disabled: { cursor: false }, modelAvailability: { cursor: { fixture: true } } })
    await expect(select('cursor default fixture')).resolves.toMatchObject({ result: { kind: 'success', text: expect.stringContaining('Current Harness: cursor') } })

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

  it('returns an automatic denial and sends the retry guidance to the owning Harness input', async () => {
    const ctx = await boot([])
    const agent = testAgent(ctx, testSession(root!, 'approval-diagnostic'))
    const inject = vi.spyOn(agent, 'inject')
    const reason = 'Auto-approval service error: the reviewer returned no usable decision\nRetry the same approval request once. If automatic approval fails again, stop and ask the user for explicit approval before proceeding.'
    vi.spyOn(AutoApproveReviewer.prototype, 'authorize').mockResolvedValue({
      decision: 'deny', reason,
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
      content: [{ type: 'text', text: `Approval rejected for codex.mcpToolCall: ${reason}` }],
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

  it('keeps the function-plugin namespace free of a default export', () => {
    expect('default' in FederatedHarnessPlugin).toBe(false)
  })
})
