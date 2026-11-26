import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  writeZcodeManagedProviderConfig,
  zcodeDesktopAppVersion,
  zcodeDshHome,
  zcodeManagedProviderConfig,
  zcodeManagedProviderConfigPath,
  zcodePlanRules,
} from '../src/providers/zcode-plans.ts'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }).catch(() => {})
})

/** Active-config fixture: two bigmodel plans, a signed-out zai plan, an umbrella, a personal provider. */
const ACTIVE_CONFIG = {
  provider: {
    'builtin:bigmodel': { name: 'Bigmodel - API Key', kind: 'anthropic', options: { baseURL: 'https://open.bigmodel.cn/api/anthropic' } },
    'builtin:bigmodel-coding-plan': {
      name: 'BigModel - Coding Plan', kind: 'anthropic', enabled: true,
      options: { apiKey: 'keyid.keysecret', baseURL: 'https://open.bigmodel.cn/api/anthropic' },
      models: { 'GLM-5.3': {}, 'GLM-5.3-Flash': {} },
    },
    'builtin:bigmodel-start-plan': {
      name: 'BigModel - Start Plan', kind: 'anthropic', enabled: true,
      options: { apiKey: 'a'.repeat(204), baseURL: 'https://zcode.z.ai/api/v1/zcode-plan/anthropic' },
      models: { 'GLM-5.3': {}, 'GLM-5.3-Flash': {} },
    },
    'builtin:zai-coding-plan': {
      name: 'Z.ai - Coding Plan', kind: 'anthropic', enabled: false,
      options: { baseURL: 'https://api.z.ai/api/anthropic' },
      models: { 'GLM-5.3': {} },
    },
    'builtin:bigmodel-offpeak-idle-plan': {
      name: 'BigModel - Idle', kind: 'anthropic', enabled: true,
      options: { baseURL: 'https://zcode.z.ai/api/v1/off-peak/anthropic' },
      models: { 'GLM-5.3': {} },
    },
    '14b51cb1-personal': { name: 'Sub2API', kind: 'openai', options: { apiKey: 'sub' }, models: {} },
  },
}

const PLAN_CACHE = {
  version: 1,
  entryStatus: { items: {
    'builtin:bigmodel-coding-plan': { status: 'available' },
    'builtin:bigmodel-start-plan': { status: 'available' },
    'builtin:zai-coding-plan': { status: 'unavailable', reason: 'coding_plan_not_authenticated' },
  } },
}

const FAMILY_SELECTION = { bigmodel: 'coding-plan:builtin:bigmodel-coding-plan' }

describe('zcodePlanRules', () => {
  it('synthesizes a rule per authenticated plan with its own endpoint and key', () => {
    const rules = zcodePlanRules(ACTIVE_CONFIG, PLAN_CACHE, FAMILY_SELECTION)
    // The start plan holds a non-signing credential (a pre-issued token
    // for the challenge-protected gateway), so only the coding plan bridges.
    expect(rules.map(({ rule, current }) => ({ id: rule.providerId, current }))).toEqual([
      { id: 'dsh-plan-bigmodel-coding-plan', current: true },
    ])
    const [coding] = rules
    expect(coding.rule).toMatchObject({
      providerName: 'Bigmodel Coding Plan',
      config: {
        group: 'standard-personal',
        access: { type: 'api-key', apiKey: 'keyid.keysecret' },
        api: { type: 'anthropic-messages', baseUrl: 'https://open.bigmodel.cn/api/anthropic' },
        personalModelIds: ['GLM-5.3', 'GLM-5.3-Flash'],
      },
    })
  })

  it('skips disabled, keyless, and unavailable plans plus non-plan entries', () => {
    const ids = zcodePlanRules(ACTIVE_CONFIG, PLAN_CACHE, {})
      .map(({ rule }) => rule.providerId)
    // The off-peak entry holds no signing key, the zai plan is signed out,
    // and the umbrella has no key at all.
    expect(ids).toEqual(['dsh-plan-bigmodel-coding-plan'])
  })

  it('uses only enabled models from the matching authenticated account plan', () => {
    const registry = {
      config: {
        providerConfigRules: { providerRules: [
          { providerId: 'account:bigmodel-team-coding-plan', config: { builtinModelIds: ['team-only'] } },
          { providerId: 'account:bigmodel-start-plan', config: { builtinModelIds: ['trial-only'] } },
          { providerId: 'account:zai-individual-coding-plan', config: { builtinModelIds: ['zai-only'] } },
          { providerId: 'account:bigmodel-individual-coding-plan', config: {
            builtinModelIds: ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash', 'GLM-5.4'],
          } },
        ] },
        modelConfigRules: { builtinProviderModelRules: [
          { providerId: 'account:bigmodel-team-coding-plan', modelId: 'GLM-5.4', config: { enabled: false } },
          { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.3-Flash', config: { enabled: false } },
        ] },
      },
    }
    expect(zcodePlanRules(ACTIVE_CONFIG, PLAN_CACHE, FAMILY_SELECTION, registry)).toMatchObject([
      { rule: { providerId: 'dsh-plan-bigmodel-coding-plan', config: { personalModelIds: ['GLM-5.4', 'GLM-5.3'] } } },
    ])
  })

  it('retains legacy models only when the registry has no matching account list', () => {
    const registry = (providerId: string) => ({
      config: { providerConfigRules: { providerRules: [{ providerId, config: { builtinModelIds: [] } }] } },
    })
    expect(zcodePlanRules(ACTIVE_CONFIG, PLAN_CACHE, FAMILY_SELECTION, registry('account:bigmodel-team-coding-plan')))
      .toEqual(zcodePlanRules(ACTIVE_CONFIG, PLAN_CACHE, FAMILY_SELECTION))
    expect(zcodePlanRules(ACTIVE_CONFIG, PLAN_CACHE, FAMILY_SELECTION, registry('account:bigmodel-individual-coding-plan')))
      .toEqual([])
  })

  it('returns nothing without an active config', () => {
    expect(zcodePlanRules(undefined, PLAN_CACHE, {})).toEqual([])
  })
})

describe('zcodeManagedProviderConfig', () => {
  it('copies user rules first and appends plan rules without collisions', () => {
    const user = {
      schemaVersion: 1,
      config: { providerConfigRules: { providerRules: [
        { providerId: 'mine', providerName: 'Mine', config: {} },
        // A user-owned bridge id wins over the synthesized one.
        { providerId: 'dsh-plan-bigmodel-coding-plan', providerName: 'User override', config: {} },
      ] } },
    }
    const rules = zcodePlanRules(ACTIVE_CONFIG, PLAN_CACHE, FAMILY_SELECTION)
    const managed = zcodeManagedProviderConfig(user, rules)
    const ids = managed?.config?.providerConfigRules?.providerRules.map(rule => rule.providerId)
    expect(ids).toEqual(['mine', 'dsh-plan-bigmodel-coding-plan'])
    const kept = managed?.config?.providerConfigRules?.providerRules.find(rule => rule.providerId === 'dsh-plan-bigmodel-coding-plan')
    expect(kept?.providerName).toBe('User override')
  })

  it('starts a fresh document when the user has no config', () => {
    const managed = zcodeManagedProviderConfig(undefined, zcodePlanRules(ACTIVE_CONFIG, PLAN_CACHE, {}))
    expect(managed?.schemaVersion).toBe(1)
    expect(managed?.config?.providerConfigRules?.providerRules).toHaveLength(1)
    expect(zcodeManagedProviderConfig(undefined, [])).toEqual({ schemaVersion: 1, config: { providerConfigRules: { providerRules: [] } } })
  })
})

describe('zcode managed config file', () => {
  it('writes atomically and skips unchanged content', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-federated-zcode-managed-'))
    roots.push(root)
    const path = zcodeManagedProviderConfigPath(root)
    expect(path).toContain(join('federated-harness', 'zcode-provider-config.json'))
    const managed = zcodeManagedProviderConfig(undefined, zcodePlanRules(ACTIVE_CONFIG, PLAN_CACHE, {}))
    expect(await writeZcodeManagedProviderConfig(path, managed)).toBe(true)
    const first = await readFile(path, 'utf8')
    expect(JSON.parse(first).config.providerConfigRules.providerRules).toHaveLength(1)
    expect(await writeZcodeManagedProviderConfig(path, managed)).toBe(false)
  })
})

describe('zcodeDesktopAppVersion', () => {
  it('reads the version from the bundle Info.plist', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-federated-zcode-plist-'))
    roots.push(root)
    const contents = join(root, 'ZCode.app', 'Contents')
    const core = join(contents, 'Resources', 'glm', 'zcode.cjs')
    await mkdir(join(contents, 'Resources', 'glm'), { recursive: true })
    await writeFile(join(contents, 'Info.plist'), [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<plist version="1.0"><dict>',
      '<key>CFBundleShortVersionString</key>',
      '<string>3.12.3</string>',
      '</dict></plist>',
    ].join('\n'))
    expect(zcodeDesktopAppVersion(core)).toBe('3.12.3')
    expect(zcodeDesktopAppVersion(join(root, 'bare', 'zcode.cjs'))).toBeUndefined()
  })
})

describe('zcodeDshHome', () => {
  it('prefers DSH_HOME over the user default', () => {
    expect(zcodeDshHome({})).toContain(join('.dsh', 'federated-harness').slice(0, 4))
    expect(zcodeDshHome({ DSH_HOME: '/tmp/dsh-alt' }).startsWith('/tmp/dsh-alt')).toBe(true)
  })
})
