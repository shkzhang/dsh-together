import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { ClaudeManagedProvider, type ClaudeProviderConfig } from '../src/providers/claude.ts'

const { queryEnvs, readUsage, close } = vi.hoisted(() => ({ queryEnvs: [] as Array<Record<string, string> | undefined>, readUsage: vi.fn(), close: vi.fn() }))

// The provider loads the SDK through a dynamic import; the mock captures the
// child environment each query composes without running a real CLI.
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (request: { options?: { env?: Record<string, string> } }) => {
    queryEnvs.push(request.options?.env)
    return { supportedModels: async () => [], usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: readUsage, close }
  },
}))

/** Minimal host face the provider reads during a model probe. */
function host(): Context {
  return {} as unknown as Context
}

function config(overrides: Partial<ClaudeProviderConfig> = {}): ClaudeProviderConfig {
  return { models: [], env: { CLAUDE_TEST_DEPLOYMENT: '1' }, disposeGraceMs: 1_000, ...overrides }
}

describe('ClaudeManagedProvider child environment', () => {
  it('forwards the official SDK fingerprint: no host client-app tag, deployment env intact', async () => {
    const provider = new ClaudeManagedProvider(host(), config())
    await provider.listModels()
    const env = queryEnvs.at(-1)
    expect(env).toBeDefined()
    // CLAUDE_AGENT_SDK_CLIENT_APP stays unset: the CLI appends it to every
    // upstream User-Agent, and that fingerprint belongs to the official SDK.
    expect(env?.CLAUDE_AGENT_SDK_CLIENT_APP).toBeUndefined()
    expect(env?.CLAUDE_TEST_DEPLOYMENT).toBe('1')
  })
})

describe('ClaudeManagedProvider plan quota', () => {
  it('uses the SDK model probe connection and skips transcript scans', async () => {
    const count = queryEnvs.length
    let reply: ((value: object) => void) | undefined
    readUsage.mockImplementationOnce(() => new Promise(resolve => { reply = resolve }))
    const provider = new ClaudeManagedProvider(host(), config())
    await expect(provider.listModels()).resolves.toEqual([])
    expect(readUsage).toHaveBeenLastCalledWith({ skipBehaviors: true })
    expect(queryEnvs).toHaveLength(count + 1)
    expect(reply).toBeTypeOf('function')
    reply?.({ rate_limits_available: true, rate_limits: { seven_day: { utilization: 12.5 } } })
    await expect(provider.readQuota()).resolves.toMatchObject({ status: 'ready', windows: [{ pool: 'all', minutes: 10_080, usedPercent: 12.5 }] })
    expect(queryEnvs).toHaveLength(count + 1)
  })
})
