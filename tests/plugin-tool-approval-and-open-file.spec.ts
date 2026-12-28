import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { createTogetherHostApi, TOGETHER_HOST_CAPABILITIES } from '../src/together-host-api.ts'
import type { HarnessCatalog } from '../src/catalog.ts'
import type { createModelInsightStore } from '../src/model-insight-store.ts'
import { COLLABORATION_SYSTEM_PROMPT } from '../src/system-prompts.ts'

function createTestRuntime(): FederatedHarnessRuntime {
  const ctx = new Context()
  return new FederatedHarnessRuntime(ctx, {
    newConversationDefaults: { harness: 'dsh', mode: 'default' },
    maxHistoryMessages: 20,
  })
}

describe('FederatedHarnessRuntime minimal plugin extension APIs', () => {
  it('marks native prompt sections as alwaysShared via registerAlwaysSharedPrompts and cleans up on dispose', () => {
    const runtime = createTestRuntime()
    expect(runtime.isAlwaysSharedPrompt('plugin:remote-ssh')).toBe(false)

    const dispose = runtime.registerAlwaysSharedPrompts(['plugin:remote-ssh'])
    expect(runtime.isAlwaysSharedPrompt('plugin:remote-ssh')).toBe(true)

    const catalog = runtime.extensionPromptCatalog({
      source: 'live',
      collaborationPrompt: COLLABORATION_SYSTEM_PROMPT,
      sections: [
        { name: 'plugin:remote-ssh', text: 'remote hosts', chars: 12, category: 'plugin', index: 0 },
        { name: 'plugin:other', text: 'other', chars: 5, category: 'plugin', index: 1 },
      ],
    })
    expect(catalog.sections.find(s => s.name === 'plugin:remote-ssh')?.alwaysShared).toBe(true)
    expect(catalog.sections.find(s => s.name === 'plugin:other')?.alwaysShared).toBeUndefined()

    dispose()
    expect(runtime.isAlwaysSharedPrompt('plugin:remote-ssh')).toBe(false)
  })

  it('evaluates plugin tool approval rules with deny > ask > allow precedence and fail-closed errors', async () => {
    const runtime = createTestRuntime()
    expect(runtime.hasToolApprovalRule('demo_read')).toBe(false)

    const disposeAllow = runtime.registerToolApprovalRules([
      {
        toolName: 'demo_read',
        classify: () => ({ decision: 'allow' }),
      },
    ])
    expect(runtime.hasToolApprovalRule('demo_read')).toBe(true)
    expect(await runtime.classifyPluginToolApproval({
      toolName: 'demo_read',
      arguments: { path: 'a.txt' },
      cwd: '/work',
      permission: { sandbox: 'read-only', approval: 'ask', network: false, autoApprove: false },
    })).toEqual({ decision: 'allow' })

    // Adding an ask rule overrides allow.
    const disposeAsk = runtime.registerToolApprovalRules([
      {
        toolName: 'demo_read',
        classify: () => ({ decision: 'ask', reason: 'needs review' }),
      },
    ])
    expect(await runtime.classifyPluginToolApproval({
      toolName: 'demo_read',
      arguments: {},
      cwd: '/work',
      permission: undefined,
    })).toEqual({ decision: 'ask', reason: 'needs review' })

    // Adding a deny rule overrides both ask and allow.
    const disposeDeny = runtime.registerToolApprovalRules([
      {
        toolName: 'demo_read',
        classify: () => ({ decision: 'deny', reason: 'blocked' }),
      },
    ])
    expect(await runtime.classifyPluginToolApproval({
      toolName: 'demo_read',
      arguments: {},
      cwd: '/work',
      permission: undefined,
    })).toEqual({ decision: 'deny', reason: 'blocked' })

    disposeDeny()
    disposeAsk()
    disposeAllow()
    expect(runtime.hasToolApprovalRule('demo_read')).toBe(false)

    // Throwing classifier fails closed to ask.
    const disposeErr = runtime.registerToolApprovalRules([
      {
        toolName: 'demo_err',
        classify: () => { throw new Error('boom') },
      },
    ])
    const verdict = await runtime.classifyPluginToolApproval({
      toolName: 'demo_err',
      arguments: {},
      cwd: '/work',
      permission: undefined,
    })
    expect(verdict?.decision).toBe('ask')
    disposeErr()
  })

  it('resolves custom URIs via registerOpenFileResolver and leaves plain paths unchanged', async () => {
    const runtime = createTestRuntime()
    expect(await runtime.resolveOpenFilePath('src/app.ts', 's1', '/work')).toBe('src/app.ts')

    const dispose = runtime.registerOpenFileResolver(async ({ path, cwd }) => {
      if (!path.startsWith('remote://')) return undefined
      return `${cwd ?? ''}/.dsh-remote/${path.slice('remote://'.length)}`
    })

    expect(await runtime.resolveOpenFilePath('remote://4090/src/train.py', 's1', '/work'))
      .toBe('/work/.dsh-remote/4090/src/train.py')
    expect(await runtime.resolveOpenFilePath('src/app.ts', 's1', '/work'))
      .toBe('src/app.ts')

    dispose()
    expect(await runtime.resolveOpenFilePath('remote://4090/src/train.py', 's1', '/work'))
      .toBe('remote://4090/src/train.py')
  })

  it('exposes the three generic capabilities on togetherHost facade', async () => {
    expect(TOGETHER_HOST_CAPABILITIES).toContain('always-shared-prompts')
    expect(TOGETHER_HOST_CAPABILITIES).toContain('tool-approval-rules')
    expect(TOGETHER_HOST_CAPABILITIES).toContain('open-file-resolvers')

    const runtime = createTestRuntime()
    const host = createTogetherHostApi({
      ctx: {} as Context,
      runtime,
      catalog: {} as HarnessCatalog,
      localHarnesses: async () => [],
      dataRoot: '/tmp/together-test',
      modelInsights: { get: vi.fn() } as unknown as ReturnType<typeof createModelInsightStore>,
    })

    const offPrompt = host.registerAlwaysSharedPrompts?.(['plugin:test'])
    expect(runtime.isAlwaysSharedPrompt('plugin:test')).toBe(true)
    offPrompt?.()
    expect(runtime.isAlwaysSharedPrompt('plugin:test')).toBe(false)

    const offRule = host.registerToolApprovalRules?.([{ toolName: 'x_tool', classify: () => ({ decision: 'allow' }) }])
    expect(runtime.hasToolApprovalRule('x_tool')).toBe(true)
    offRule?.()
    expect(runtime.hasToolApprovalRule('x_tool')).toBe(false)

    const offResolver = host.registerOpenFileResolver?.(ctx => ctx.path === 'scheme://a' ? '/tmp/a' : undefined)
    expect(await runtime.resolveOpenFilePath('scheme://a', 's1', '/work')).toBe('/tmp/a')
    offResolver?.()
  })
})
