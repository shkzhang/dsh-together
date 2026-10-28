import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SubprocessRuntime, {
  type SubprocessHandle,
  type SubprocessSpawnSpec,
  type SubprocessTerminalHandle,
  type SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { AutoApproveReviewer } from '../src/auto-approve.ts'
import * as FederatedHarnessPlugin from '../src/index.ts'
import { testAgent, testSession } from './harness.ts'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  vi.restoreAllMocks()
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

async function boot(pluginConfig: readonly string[]): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-federated-loader-'))
  // Hermetic settings: the runtime's seed and last-selection records resolve
  // through DSH_HOME, which must stay inside this temp root.
  process.env.DSH_HOME = root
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

describe('real Loader composition', () => {
  it('loads all three providers and exposes the Session-scoped /harness command', async () => {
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
      expect(ctx.federatedHarness.list().map(provider => provider.id)).toEqual(['codex', 'claude', 'zcode'])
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

  it('returns an automatic denial and sends its service error to the owning Harness input', async () => {
    const ctx = await boot([])
    const agent = testAgent(ctx, testSession(root!, 'approval-diagnostic'))
    const inject = vi.spyOn(agent, 'inject')
    vi.spyOn(AutoApproveReviewer.prototype, 'authorize').mockResolvedValue({
      decision: 'deny', reason: 'Auto-approval service error: endpoint returned 503',
    })
    const human = vi.fn(async () => 'allowed-once' as const)
    const outcome = await ctx.waterfall('approval/request', { agent, toolName: 'codex.command_execution' }, human)
    expect(outcome).toBe('rejected')
    expect(human).not.toHaveBeenCalled()
    expect(inject).toHaveBeenCalledWith(expect.objectContaining({
      source: {
        kind: 'federated-harness',
        form: 'notice',
        summary: 'Approval rejected for codex.command_execution',
      },
      content: [{ type: 'text', text: 'Approval rejected for codex.command_execution: Auto-approval service error: endpoint returned 503' }],
    }))
  })

  it('keeps the function-plugin namespace free of a default export', () => {
    expect('default' in FederatedHarnessPlugin).toBe(false)
  })
})
