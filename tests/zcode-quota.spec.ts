/** Exercise personal Coding Plan quota requests without accessing an account or the network. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { glmCodingPlanQuota, parseNativeQuota } from '../src/native-quota.ts'
import { ZcodeManagedProvider } from '../src/providers/zcode.ts'
import { readZcodeActivePlanQuota, readZcodeCodingPlanQuota, readZcodePersonalQuota } from '../src/providers/zcode-quota.ts'

const personalRule = {
  providerId: 'mine', providerName: 'Mine', templateId: 'zai-api', config: {
    personalModelIds: ['GLM-5.3'], access: { type: 'api-key', apiKey: 'example.fixture' },
    api: { baseUrl: 'https://api.z.ai/api/coding/paas/v4' },
  },
}
const personalConfig = (...providerRules: unknown[]) => ({ schemaVersion: 1, config: { providerConfigRules: { providerRules } } })

const bigmodelPlanId = 'builtin:bigmodel-coding-plan'
const zaiPlanId = 'builtin:zai-coding-plan'
const bigmodelPlan = { enabled: true, options: { baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4', apiKey: 'bigmodel.fixture' } }
const zaiPlan = { enabled: true, options: { baseURL: 'https://api.z.ai/api/coding/paas/v4', apiKey: 'zai.fixture' } }
const thirdParty = { enabled: true, options: { baseURL: 'https://third-party.example/v1', apiKey: 'gateway.fixture' } }

const config = { platform: 'zai' as const, apiKeyEnv: 'DSH_TEST_GLM_PLAN_KEY', timeoutMs: 5000 }
const reply = { code: 0, data: { limits: [
  { type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 100, currentValue: 25, nextResetTime: 1_800_000_000_000 },
  { type: 'TOKENS_LIMIT', unit: 6, usage: 100, remaining: 20, percentage: 79 },
  { type: 'TIME_LIMIT', unit: 5, percentage: 0 },
  { type: 'TIME_LIMIT', unit: 3, percentage: 42 },
  { type: 'UNRECOGNIZED', unit: 6, percentage: 42 },
  { type: 'TOKENS_LIMIT', unit: 17, percentage: 42 },
] } }

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('ZCode personal Coding Plan quota', () => {
  it('keeps hours, week and tool calls separate across the client RPC', () => {
    const snapshot = { status: 'ready', observedAt: 123, ...glmCodingPlanQuota(reply) }
    expect(parseNativeQuota(snapshot)).toEqual({
      status: 'ready', observedAt: 123, windows: [
        { minutes: 300, usedPercent: 25, resetsAt: 1_800_000_000_000 },
        { minutes: 10_080, usedPercent: 80 },
        { pool: 'tools', period: 'month', usedPercent: 0 },
      ],
    })
    expect(glmCodingPlanQuota({ ...reply, code: 200 })).toEqual(glmCodingPlanQuota(reply))
    expect(glmCodingPlanQuota({ data: reply.data })).toEqual(glmCodingPlanQuota(reply))
    expect(glmCodingPlanQuota({ ...reply, code: 401 })).toEqual({ windows: [] })
    expect(glmCodingPlanQuota({ ...reply, success: false })).toEqual({ windows: [] })
  })

  it('uses only the explicitly selected vendor and key, with no redirect or ZCode identity headers', async () => {
    vi.stubEnv(config.apiKeyEnv, 'test-key')
    const fetchQuota = vi.fn(async () => Response.json(reply))
    vi.stubGlobal('fetch', fetchQuota)
    const signal = new AbortController().signal
    expect((await readZcodeCodingPlanQuota(config, signal)).windows).toHaveLength(3)
    expect((await readZcodeCodingPlanQuota({ ...config, platform: 'bigmodel' }, signal)).windows).toHaveLength(3)
    const init = { signal, redirect: 'error', headers: { Authorization: 'test-key', Accept: 'application/json' } }
    expect(fetchQuota.mock.calls).toEqual([
      ['https://api.z.ai/api/monitor/usage/quota/limit', init],
      ['https://open.bigmodel.cn/api/monitor/usage/quota/limit', init],
    ])
  })

  it('does not query without a dedicated key or fall back after an HTTP error', async () => {
    vi.stubEnv(config.apiKeyEnv, undefined)
    const fetchQuota = vi.fn(async () => new Response('denied', { status: 403 }))
    vi.stubGlobal('fetch', fetchQuota)
    const signal = new AbortController().signal
    await expect(readZcodeCodingPlanQuota(config, signal)).resolves.toEqual({ windows: [], reason: 'zcode-plan-key-missing' })
    expect(fetchQuota).not.toHaveBeenCalled()
    vi.stubEnv(config.apiKeyEnv, 'test-key')
    await expect(readZcodeCodingPlanQuota(config, signal)).resolves.toEqual({ windows: [] })
    expect(fetchQuota).toHaveBeenCalledOnce()
  })

  it('reuses a personal key only for its official provider', async () => {
    const fetchQuota = vi.fn(async () => Response.json(reply))
    vi.stubGlobal('fetch', fetchQuota)
    const signal = new AbortController().signal
    const custom = (baseUrl: string) => ({ ...personalRule, config: { ...personalRule.config, api: { baseUrl } } })
    const without = [
      personalConfig(custom('https://api.z.ai.example.test')),
      personalConfig(custom('https://api.z.ai:444')),
      personalConfig(custom('https://open.bigmodel.cn')),
      personalConfig({ ...personalRule, providerId: 'account:zai' }),
      personalConfig({ ...personalRule, config: { ...personalRule.config, access: { type: 'oauth' } } }),
      personalConfig({ ...personalRule, config: { ...personalRule.config, access: { type: 'api-key', apiKey: 'not.a.key' } } }),
      personalConfig(personalRule, { ...personalRule, config: { ...personalRule.config, access: { type: 'api-key', apiKey: 'another.fixture' } } }),
    ]
    for (const doc of without) {
      await expect(readZcodePersonalQuota(doc, signal)).resolves.toEqual({ windows: [], reason: 'zcode-plan-not-configured' })
    }
    expect(fetchQuota).not.toHaveBeenCalled()
    await expect(readZcodePersonalQuota(personalConfig(personalRule), signal)).resolves.toEqual(glmCodingPlanQuota(reply))
    expect(fetchQuota).toHaveBeenCalledExactlyOnceWith('https://api.z.ai/api/monitor/usage/quota/limit', {
      signal, redirect: 'error', headers: { Authorization: 'example.fixture', Accept: 'application/json' },
    })
  })

  it('ignores disabled plans, unavailable plans, wrong platform URLs, and non-plan credentials', async () => {
    const fetchQuota = vi.fn(async () => Response.json(reply))
    vi.stubGlobal('fetch', fetchQuota)
    const signal = new AbortController().signal
    const read = (plan: object, status = 'available') => readZcodeActivePlanQuota({ provider: {
      [bigmodelPlanId]: plan,
      'builtin:bigmodel-start-plan': bigmodelPlan,
      'builtin:bigmodel-team-coding-plan': bigmodelPlan,
      custom: thirdParty,
    } }, { entryStatus: { items: { [bigmodelPlanId]: { status } } } }, undefined, signal)
    await expect(read({ ...bigmodelPlan, enabled: false })).resolves.toBeUndefined()
    await expect(read(bigmodelPlan, 'unavailable')).resolves.toBeUndefined()
    await expect(read({ ...bigmodelPlan, options: { ...bigmodelPlan.options, baseURL: thirdParty.options.baseURL } })).resolves.toBeUndefined()
    await expect(read(zaiPlan)).resolves.toBeUndefined()
    await expect(read({ ...bigmodelPlan, options: { ...bigmodelPlan.options, apiKey: 'header.payload.signature' } })).resolves.toBeUndefined()
    expect(fetchQuota).not.toHaveBeenCalled()
  })

  it('uses the selected official family when both official plans are active', async () => {
    const fetchQuota = vi.fn(async () => Response.json(reply))
    vi.stubGlobal('fetch', fetchQuota)
    const signal = new AbortController().signal
    const active = { provider: { [bigmodelPlanId]: bigmodelPlan, [zaiPlanId]: zaiPlan, custom: thirdParty } }
    const settings = {
      providerFamilyDomain: 'zai',
      modelProviderFamilySelectedKeys: { bigmodel: `coding-plan:${bigmodelPlanId}`, zai: `coding-plan:${zaiPlanId}` },
    }
    await expect(readZcodeActivePlanQuota(active, undefined, settings, signal)).resolves.toEqual(glmCodingPlanQuota(reply))
    expect(fetchQuota).toHaveBeenCalledExactlyOnceWith('https://api.z.ai/api/monitor/usage/quota/limit', {
      signal, redirect: 'error', headers: { Authorization: 'zai.fixture', Accept: 'application/json' },
    })
  })

  it('reads the official Desktop plan even with a third-party model selected, respects overrides, and cancels on disposal', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-zcode-quota-test-'))
    const registry = join(home, 'registry.json')
    const personal = join(home, 'v2', 'provider_config.json')
    await mkdir(join(home, 'v2'))
    await writeFile(registry, JSON.stringify({ config: {} }))
    await writeFile(personal, JSON.stringify(personalConfig(personalRule)))
    await writeFile(join(home, 'v2', 'config.json'), JSON.stringify({ provider: {
      custom: thirdParty, [bigmodelPlanId]: bigmodelPlan,
    } }))
    await writeFile(join(home, 'v2', 'setting.json'), JSON.stringify({
      modelProviderFamilySelectedKeys: { bigmodel: 'provider:custom' },
    }))
    vi.stubEnv('ZCODE_BUILTIN_PROVIDER_CONFIG_FILE', registry)
    vi.stubEnv('ZCODE_PERSONAL_PROVIDER_CONFIG_FILE', personal)
    vi.stubEnv(config.apiKeyEnv, 'test-key')
    const fetchQuota = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    }))
    vi.stubGlobal('fetch', fetchQuota)
    const ctx = {} as Context
    const base = { models: [], env: {}, disposeGraceMs: 50, home, binary: join(home, 'zcode.cjs') }
    await writeFile(base.binary, '')
    const automatic = new ZcodeManagedProvider(ctx, base)
    const disabled = new ZcodeManagedProvider(ctx, { ...base, codingPlanQuota: false })
    const provider = new ZcodeManagedProvider(ctx, { ...base, codingPlanQuota: config })
    try {
      await expect(disabled.readQuota()).resolves.toEqual({ status: 'unsupported' })
      expect(await disabled.listModels()).toHaveLength(1)
      await expect(provider.readQuota()).resolves.toEqual({ status: 'not-loaded' })
      expect(fetchQuota).not.toHaveBeenCalled()
      const catalogs = await Promise.all([provider.listModels(), provider.listModels()])
      for (const rows of catalogs) expect(rows.map(row => row.id)).toEqual(['mine/GLM-5.3'])
      expect(fetchQuota).toHaveBeenCalledOnce()
      expect(fetchQuota.mock.calls[0]?.[1].headers).toMatchObject({ Authorization: 'test-key' })
      await provider.dispose()
      expect(fetchQuota.mock.calls[0]?.[1].signal?.aborted).toBe(true)
      await expect(provider.readQuota()).resolves.toEqual({ status: 'unavailable' })
      fetchQuota.mockResolvedValueOnce(Response.json(reply))
      await expect(automatic.readQuota()).resolves.toEqual({ status: 'not-loaded' })
      await automatic.listModels()
      await vi.waitFor(async () => { expect((await automatic.readQuota()).status).toBe('ready') })
      expect(fetchQuota.mock.calls[1]?.[0]).toBe('https://open.bigmodel.cn/api/monitor/usage/quota/limit')
      expect(fetchQuota.mock.calls[1]?.[1].headers).toMatchObject({ Authorization: 'bigmodel.fixture' })
    } finally {
      await provider.dispose()
      await automatic.dispose()
      await disabled.dispose()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('does not parse oversized responses', async () => {
    vi.stubEnv(config.apiKeyEnv, 'test-key')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(reply) + ' '.repeat(256 * 1024))))
    await expect(readZcodeCodingPlanQuota(config, new AbortController().signal)).resolves.toEqual({ windows: [] })
  })
})
