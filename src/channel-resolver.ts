/**
 * Provider/channel discovery for Together Harnesses.
 *
 * When `@harness-together/cc-switch` is installed and provides the optional
 * `ccSwitchHost` Cordis service, reads authoritative active provider metadata
 * (id, name, official vs custom, billingMultiplier, spend limits).
 *
 * When `ccSwitchHost` is absent, falls back cleanly to lightweight native
 * config inspection (`~/.codex/config.toml`, `~/.claude/settings.json`,
 * `~/.gemini/config/config.json`, ZCode provider rules & model catalog) so
 * third-party relays are never misclassified as official subscriptions.
 *
 * @module dsh-together/channel-resolver
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { HarnessId } from './contracts.ts'
import { HARNESS_IDS } from './harness-ids.ts'

/** Minimal read-only shape of the optional `ccSwitchHost` Cordis service. */
export interface CcSwitchChannelInfoLike {
  readonly id: string
  readonly name: string
  readonly active: boolean
  readonly isOfficial: boolean
  readonly category?: string
  readonly billingMultiplier?: number
  readonly limitDailyUsd?: number
  readonly limitMonthlyUsd?: number
  readonly endpoint?: string
}

export interface CcSwitchAppChannelsLike {
  readonly app: string
  readonly additive: boolean
  readonly mode: string
  readonly activeId?: string
  readonly channels: readonly CcSwitchChannelInfoLike[]
}

export interface CcSwitchChannelsSnapshotLike {
  readonly fetchedAt: number
  readonly apps: Readonly<Record<string, CcSwitchAppChannelsLike | undefined>>
}

export interface CcSwitchHostLike {
  getChannels(force?: boolean): Promise<CcSwitchChannelsSnapshotLike>
  onChanged(listener: () => void): () => void
}

/** Where a channel's metadata was discovered from. */
export type ChannelSource = 'cc-switch' | 'native-config' | 'zcode-config' | 'default'

/** Resolved descriptor of one active/configured provider channel on a Harness. */
export interface ChannelDescriptor {
  readonly channelKey: string
  readonly harness: HarnessId
  readonly channelId: string
  readonly label: string
  readonly isOfficial: boolean
  readonly source: ChannelSource
  readonly active: boolean
  readonly billingMultiplier?: number
  readonly limitDailyUsd?: number
  readonly limitMonthlyUsd?: number
  readonly endpoint?: string
}

/** Snapshot of all discovered channels grouped by Harness. */
export interface ResolvedChannelsSnapshot {
  readonly ccSwitchConnected: boolean
  readonly byHarness: Readonly<Record<HarnessId, readonly ChannelDescriptor[]>>
  readonly zcodeModelToProvider: ReadonlyMap<string, string>
  readonly zcodePrefixToProvider: ReadonlyMap<string, string>
}

/** Canonical channel key (`"${harness}::${channelId}"`). */
export function makeChannelKey(harness: HarnessId, channelId: string): string {
  const clean = channelId.trim() || 'default'
  return `${harness}::${clean}`
}

/** Harnesses that only run a single active upstream provider at a time. */
export const SINGLE_CHANNEL_HARNESSES: ReadonlySet<HarnessId> = new Set([
  'codex',
  'claude',
  'antigravity',
  'grok',
])

const HARNESS_TO_CC_SWITCH_APP: Readonly<Partial<Record<HarnessId, string>>> = {
  dsh: 'dsh',
  codex: 'codex',
  claude: 'claude',
  zcode: 'zcode',
  copilot: 'copilot',
  opencode: 'opencode',
  kimi: 'kimi',
  antigravity: 'agy',
  grok: 'grokbuild',
}

function extractHostLabel(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined
  const trimmed = rawUrl.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`)
    return parsed.host || undefined
  } catch {
    return undefined
  }
}

function isOfficialHost(host: string | undefined, suffixes: readonly string[]): boolean {
  if (!host) return false
  const lower = host.toLowerCase().split(':')[0] ?? ''
  return suffixes.some(s => lower === s || lower.endsWith(`.${s}`))
}

function readJsonSafe(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function readCodexNativeChannel(home: string): ChannelDescriptor {
  const file = join(home, '.codex', 'config.toml')
  if (!existsSync(file)) {
    return {
      channelKey: makeChannelKey('codex', 'official'),
      harness: 'codex',
      channelId: 'official',
      label: 'OpenAI Official',
      isOfficial: true,
      source: 'default',
      active: true,
    }
  }
  try {
    const text = readFileSync(file, 'utf8')
    const providerMatch = text.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/m)
    const providerName = providerMatch?.[1]?.trim()
    const baseUrlMatch = text.match(/^\s*base_url\s*=\s*["']([^"']+)["']/m)
    const baseUrl = baseUrlMatch?.[1]?.trim()
    const host = extractHostLabel(baseUrl)

    const isCustomProvider = Boolean(
      providerName && providerName.toLowerCase() !== 'openai',
    )
    const isCustomHost = Boolean(
      host && !isOfficialHost(host, ['openai.com', 'chatgpt.com']),
    )

    if (isCustomProvider || isCustomHost) {
      const id = host ? `custom:${host}` : `custom:${providerName || 'api'}`
      return {
        channelKey: makeChannelKey('codex', id),
        harness: 'codex',
        channelId: id,
        label: host ?? providerName ?? 'Custom API',
        isOfficial: false,
        source: 'native-config',
        active: true,
        ...(baseUrl ? { endpoint: baseUrl } : {}),
      }
    }
    return {
      channelKey: makeChannelKey('codex', 'official'),
      harness: 'codex',
      channelId: 'official',
      label: 'OpenAI Official',
      isOfficial: true,
      source: 'native-config',
      active: true,
    }
  } catch {
    return {
      channelKey: makeChannelKey('codex', 'official'),
      harness: 'codex',
      channelId: 'official',
      label: 'OpenAI Official',
      isOfficial: true,
      source: 'default',
      active: true,
    }
  }
}

function readClaudeNativeChannel(home: string): ChannelDescriptor {
  const settings = readJsonSafe(join(home, '.claude', 'settings.json'))
  const envObj = settings?.env && typeof settings.env === 'object' && !Array.isArray(settings.env)
    ? (settings.env as Record<string, unknown>)
    : undefined
  const baseUrl = (typeof envObj?.ANTHROPIC_BASE_URL === 'string' && envObj.ANTHROPIC_BASE_URL.trim())
    || process.env.ANTHROPIC_BASE_URL?.trim()
    || undefined
  const host = extractHostLabel(baseUrl)
  if (baseUrl && !isOfficialHost(host, ['anthropic.com'])) {
    const id = host ? `custom:${host}` : 'custom:anthropic-relay'
    return {
      channelKey: makeChannelKey('claude', id),
      harness: 'claude',
      channelId: id,
      label: host ?? 'Custom API',
      isOfficial: false,
      source: 'native-config',
      active: true,
      endpoint: baseUrl,
    }
  }
  return {
    channelKey: makeChannelKey('claude', 'official'),
    harness: 'claude',
    channelId: 'official',
    label: 'Anthropic Official',
    isOfficial: true,
    source: settings ? 'native-config' : 'default',
    active: true,
  }
}

function readAntigravityNativeChannel(home: string): ChannelDescriptor {
  const cfg = readJsonSafe(join(home, '.gemini', 'config', 'config.json'))
  const gateway = cfg?.gateway && typeof cfg.gateway === 'object' && !Array.isArray(cfg.gateway)
    ? (cfg.gateway as Record<string, unknown>)
    : undefined
  const gwEnabled = gateway?.enabled === true
  const gwUrl = typeof gateway?.url === 'string' ? gateway.url.trim() : ''
  const host = extractHostLabel(gwUrl)
  if (gwEnabled || (gwUrl && !isOfficialHost(host, ['googleapis.com', 'google.com']))) {
    const id = host ? `custom:${host}` : 'custom:gateway'
    return {
      channelKey: makeChannelKey('antigravity', id),
      harness: 'antigravity',
      channelId: id,
      label: host ?? 'Custom Gateway',
      isOfficial: false,
      source: 'native-config',
      active: true,
      ...(gwUrl ? { endpoint: gwUrl } : {}),
    }
  }
  return {
    channelKey: makeChannelKey('antigravity', 'official'),
    harness: 'antigravity',
    channelId: 'official',
    label: 'Google Official',
    isOfficial: true,
    source: cfg ? 'native-config' : 'default',
    active: true,
  }
}

function isOfficialZcodeProviderId(id: string): boolean {
  const lower = id.trim().toLowerCase()
  return lower.startsWith('account:')
    || lower.startsWith('dsh-plan-')
    || lower.startsWith('builtin:')
    || lower.includes('bigmodel-coding-plan')
    || lower.includes('bigmodel-start-plan')
}

function humanizeProviderId(id: string): string {
  if (id === 'dsh-plan-bigmodel-coding-plan') return 'Bigmodel Coding Plan'
  if (id === 'account:bigmodel-start-plan') return 'Bigmodel Start Plan'
  if (id.startsWith('dsh-plan-')) return id.slice('dsh-plan-'.length)
  if (id.startsWith('account:')) return id.slice('account:'.length)
  return id
}

interface ZcodeLocalDiscovery {
  readonly channels: readonly ChannelDescriptor[]
  readonly modelToProvider: Map<string, string>
  readonly prefixToProvider: Map<string, string>
}

function readZcodeLocalDiscovery(dataRoot: string): ZcodeLocalDiscovery {
  const modelToProvider = new Map<string, string>()
  const prefixToProvider = new Map<string, string>()
  const namesById = new Map<string, string>()
  const activeIds = new Set<string>()

  // 1. Read zcode-provider-config.json for display names
  const cfg = readJsonSafe(join(dataRoot, 'zcode-provider-config.json'))
  const inner = cfg?.config && typeof cfg.config === 'object' ? (cfg.config as Record<string, unknown>) : undefined
  const pcr = inner?.providerConfigRules && typeof inner.providerConfigRules === 'object'
    ? (inner.providerConfigRules as Record<string, unknown>)
    : undefined
  const rules = Array.isArray(pcr?.providerRules) ? pcr.providerRules : []
  for (const raw of rules) {
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    const id = typeof rec.providerId === 'string' ? rec.providerId.trim() : ''
    if (!id) continue
    const name = typeof rec.providerName === 'string' && rec.providerName.trim()
      ? rec.providerName.trim()
      : humanizeProviderId(id)
    namesById.set(id, name)
  }

  // 2. Read cached ZCode model catalog to discover active providerIds & model -> provider mapping
  const catalog = readJsonSafe(join(dataRoot, 'model-catalogs', 'zcode.json'))
  const models = Array.isArray(catalog?.models) ? catalog.models : []
  for (const raw of models) {
    if (!raw || typeof raw !== 'object') continue
    const m = raw as Record<string, unknown>
    const modelId = typeof m.id === 'string' ? m.id.trim() : ''
    const providerId = typeof m.providerId === 'string' ? m.providerId.trim() : ''
    if (!providerId) continue
    activeIds.add(providerId)
    if (modelId) {
      modelToProvider.set(modelId.toLowerCase(), providerId)
      const slash = modelId.indexOf('/')
      if (slash > 0) {
        const prefix = modelId.slice(0, slash).trim().toLowerCase()
        if (prefix && !prefixToProvider.has(prefix)) {
          prefixToProvider.set(prefix, providerId)
        }
        if (!namesById.has(providerId)) {
          namesById.set(providerId, humanizeProviderId(providerId))
        }
      }
    }
  }

  const channels: ChannelDescriptor[] = []
  for (const id of activeIds) {
    channels.push({
      channelKey: makeChannelKey('zcode', id),
      harness: 'zcode',
      channelId: id,
      label: namesById.get(id) ?? humanizeProviderId(id),
      isOfficial: isOfficialZcodeProviderId(id),
      source: 'zcode-config',
      active: true,
    })
  }
  return { channels, modelToProvider, prefixToProvider }
}

function defaultChannelForHarness(harness: HarnessId, home: string): ChannelDescriptor {
  if (harness === 'codex') return readCodexNativeChannel(home)
  if (harness === 'claude') return readClaudeNativeChannel(home)
  if (harness === 'antigravity') return readAntigravityNativeChannel(home)
  const officialByDefault = harness === 'grok' || harness === 'copilot' || harness === 'cursor' || harness === 'kimi'
  return {
    channelKey: makeChannelKey(harness, officialByDefault ? 'official' : 'default'),
    harness,
    channelId: officialByDefault ? 'official' : 'default',
    label: officialByDefault ? 'Official' : 'Default',
    isOfficial: officialByDefault,
    source: 'default',
    active: true,
  }
}

export interface ChannelResolver {
  /** Discover active channels across all Harnesses (uses CC Switch if installed, else native configs). */
  discover(opts?: {
    readonly force?: boolean
    readonly observedProviders?: Readonly<Partial<Record<HarnessId, readonly string[]>>>
  }): Promise<ResolvedChannelsSnapshot>
  /** Resolve the concrete channel for a given `(harness, provider?, model?)` call or route. */
  resolveForRoute(
    query: { readonly harness: HarnessId; readonly provider?: string; readonly model?: string },
    snapshot?: ResolvedChannelsSnapshot,
  ): Promise<ChannelDescriptor>
  /** Synchronously resolve using the latest cached discovery snapshot (best-effort for hot paths). */
  resolveForRouteSync(
    query: { readonly harness: HarnessId; readonly provider?: string; readonly model?: string },
  ): ChannelDescriptor
  /** Subscribe to upstream provider changes (e.g. CC Switch switch/save). */
  onChanged(listener: () => void): () => void
  /** Clear cached discovery snapshot. */
  invalidate(): void
  dispose(): void
}

const DISCOVERY_CACHE_TTL_MS = 4000

/**
 * Create a ChannelResolver that optionally binds to `ccSwitchHost` on the Cordis
 * context and degrades gracefully to native CLI/config detection when absent.
 */
export function createChannelResolver(deps: {
  readonly dataRoot: string
  readonly ctx?: Context
  readonly homeDir?: string
  readonly ccSwitchHost?: CcSwitchHostLike
}): ChannelResolver {
  const home = deps.homeDir ?? homedir()
  const listeners = new Set<() => void>()
  let liveCcSwitchHost: CcSwitchHostLike | undefined = deps.ccSwitchHost
  let offCcSwitch: (() => void) | undefined
  let cached: { readonly at: number; readonly snapshot: ResolvedChannelsSnapshot } | undefined

  const notify = () => {
    cached = undefined
    for (const listener of [...listeners]) {
      try { listener() } catch { /* ignore subscriber error */ }
    }
  }

  const attachCcSwitch = (host: CcSwitchHostLike | undefined) => {
    if (!host || host === liveCcSwitchHost) return
    offCcSwitch?.()
    liveCcSwitchHost = host
    try {
      offCcSwitch = host.onChanged(() => notify())
    } catch {
      offCcSwitch = undefined
    }
    notify()
  }

  if (deps.ccSwitchHost) {
    try {
      offCcSwitch = deps.ccSwitchHost.onChanged(() => notify())
    } catch {
      offCcSwitch = undefined
    }
  }

  // Optionally attach to `ccSwitchHost` if the companion plugin is loaded now or later.
  const anyCtx = deps.ctx as unknown as {
    get?(key: string): unknown
    inject?(names: readonly string[], fn: (scope: { get(key: string): unknown; effect?(fn: () => (() => void) | void, label?: string): void }) => void): void
  } | undefined
  if (!liveCcSwitchHost && typeof anyCtx?.get === 'function') {
    const existing = anyCtx.get('ccSwitchHost') as CcSwitchHostLike | undefined
    if (existing && typeof existing.getChannels === 'function') {
      attachCcSwitch(existing)
    }
  }
  if (!deps.ccSwitchHost && typeof anyCtx?.inject === 'function') {
    try {
      anyCtx.inject(['ccSwitchHost'], (scope) => {
        const host = scope.get('ccSwitchHost') as CcSwitchHostLike | undefined
        if (host && typeof host.getChannels === 'function') {
          attachCcSwitch(host)
          scope.effect?.(() => () => {
            if (liveCcSwitchHost === host) {
              offCcSwitch?.()
              offCcSwitch = undefined
              liveCcSwitchHost = undefined
              notify()
            }
          }, 'together: detach ccSwitchHost')
        }
      })
    } catch {
      // Optional integration — never fail if host context doesn't support inject.
    }
  }

  const buildSnapshot = async (
    force: boolean,
    observedProviders?: Readonly<Partial<Record<HarnessId, readonly string[]>>>,
  ): Promise<ResolvedChannelsSnapshot> => {
    const now = Date.now()
    if (!force && !observedProviders && cached && now - cached.at < DISCOVERY_CACHE_TTL_MS) {
      return cached.snapshot
    }

    let ccSnapshot: CcSwitchChannelsSnapshotLike | undefined
    let ccSwitchConnected = false
    if (liveCcSwitchHost) {
      try {
        ccSnapshot = await liveCcSwitchHost.getChannels(force)
        ccSwitchConnected = true
      } catch {
        ccSwitchConnected = false
      }
    }

    const zcodeLocal = readZcodeLocalDiscovery(deps.dataRoot)
    const byHarness = {} as Record<HarnessId, readonly ChannelDescriptor[]>

    for (const harness of HARNESS_IDS) {
      const ccAppName = HARNESS_TO_CC_SWITCH_APP[harness]
      const ccApp = ccAppName ? ccSnapshot?.apps[ccAppName] : undefined
      const ccActive = (ccApp?.channels ?? []).filter(c => c.active)
      const ccById = new Map<string, CcSwitchChannelInfoLike>()
      for (const ch of ccApp?.channels ?? []) ccById.set(ch.id, ch)

      if (SINGLE_CHANNEL_HARNESSES.has(harness)) {
        const activeOne = ccActive[0] ?? (ccApp?.activeId ? ccById.get(ccApp.activeId) : undefined)
        if (activeOne) {
          byHarness[harness] = [{
            channelKey: makeChannelKey(harness, activeOne.id),
            harness,
            channelId: activeOne.id,
            label: activeOne.name || activeOne.id,
            isOfficial: activeOne.isOfficial,
            source: 'cc-switch',
            active: true,
            ...(activeOne.billingMultiplier !== undefined ? { billingMultiplier: activeOne.billingMultiplier } : {}),
            ...(activeOne.limitDailyUsd !== undefined ? { limitDailyUsd: activeOne.limitDailyUsd } : {}),
            ...(activeOne.limitMonthlyUsd !== undefined ? { limitMonthlyUsd: activeOne.limitMonthlyUsd } : {}),
            ...(activeOne.endpoint ? { endpoint: activeOne.endpoint } : {}),
          }]
        } else {
          byHarness[harness] = [defaultChannelForHarness(harness, home)]
        }
        continue
      }

      if (harness === 'zcode') {
        const merged = new Map<string, ChannelDescriptor>()
        // Start from ZCode local catalog/config (has both official Bigmodel plans and custom providers)
        for (const localCh of zcodeLocal.channels) {
          const ccMeta = ccById.get(localCh.channelId)
          merged.set(localCh.channelId, {
            ...localCh,
            label: ccMeta?.name || localCh.label,
            isOfficial: ccMeta ? ccMeta.isOfficial : localCh.isOfficial,
            source: ccMeta ? 'cc-switch' : localCh.source,
            ...(ccMeta?.billingMultiplier !== undefined ? { billingMultiplier: ccMeta.billingMultiplier } : {}),
            ...(ccMeta?.limitDailyUsd !== undefined ? { limitDailyUsd: ccMeta.limitDailyUsd } : {}),
            ...(ccMeta?.limitMonthlyUsd !== undefined ? { limitMonthlyUsd: ccMeta.limitMonthlyUsd } : {}),
            ...(ccMeta?.endpoint ? { endpoint: ccMeta.endpoint } : {}),
          })
        }
        // Add any active CC Switch zcode providers not already present
        for (const ch of ccActive) {
          if (merged.has(ch.id)) continue
          merged.set(ch.id, {
            channelKey: makeChannelKey('zcode', ch.id),
            harness: 'zcode',
            channelId: ch.id,
            label: ch.name || ch.id,
            isOfficial: ch.isOfficial,
            source: 'cc-switch',
            active: true,
            ...(ch.billingMultiplier !== undefined ? { billingMultiplier: ch.billingMultiplier } : {}),
            ...(ch.limitDailyUsd !== undefined ? { limitDailyUsd: ch.limitDailyUsd } : {}),
            ...(ch.limitMonthlyUsd !== undefined ? { limitMonthlyUsd: ch.limitMonthlyUsd } : {}),
            ...(ch.endpoint ? { endpoint: ch.endpoint } : {}),
          })
        }
        // Include observed spend providers if non-placeholder
        for (const prov of observedProviders?.zcode ?? []) {
          if (!prov || prov === 'federated/zcode' || merged.has(prov)) continue
          const ccMeta = ccById.get(prov)
          merged.set(prov, {
            channelKey: makeChannelKey('zcode', prov),
            harness: 'zcode',
            channelId: prov,
            label: ccMeta?.name || humanizeProviderId(prov),
            isOfficial: ccMeta ? ccMeta.isOfficial : isOfficialZcodeProviderId(prov),
            source: ccMeta ? 'cc-switch' : 'default',
            active: true,
            ...(ccMeta?.billingMultiplier !== undefined ? { billingMultiplier: ccMeta.billingMultiplier } : {}),
            ...(ccMeta?.limitDailyUsd !== undefined ? { limitDailyUsd: ccMeta.limitDailyUsd } : {}),
            ...(ccMeta?.limitMonthlyUsd !== undefined ? { limitMonthlyUsd: ccMeta.limitMonthlyUsd } : {}),
          })
        }
        const list = [...merged.values()]
        byHarness.zcode = list.length > 0 ? list : [defaultChannelForHarness('zcode', home)]
        continue
      }

      if (harness === 'dsh') {
        const merged = new Map<string, ChannelDescriptor>()
        for (const ch of ccActive) {
          merged.set(ch.id, {
            channelKey: makeChannelKey('dsh', ch.id),
            harness: 'dsh',
            channelId: ch.id,
            label: ch.name || ch.id,
            isOfficial: false,
            source: 'cc-switch',
            active: true,
            ...(ch.billingMultiplier !== undefined ? { billingMultiplier: ch.billingMultiplier } : {}),
            ...(ch.limitDailyUsd !== undefined ? { limitDailyUsd: ch.limitDailyUsd } : {}),
            ...(ch.limitMonthlyUsd !== undefined ? { limitMonthlyUsd: ch.limitMonthlyUsd } : {}),
            ...(ch.endpoint ? { endpoint: ch.endpoint } : {}),
          })
        }
        for (const prov of observedProviders?.dsh ?? []) {
          if (!prov || merged.has(prov)) continue
          const ccMeta = ccById.get(prov)
          merged.set(prov, {
            channelKey: makeChannelKey('dsh', prov),
            harness: 'dsh',
            channelId: prov,
            label: ccMeta?.name || prov,
            isOfficial: false,
            source: ccMeta ? 'cc-switch' : 'default',
            active: true,
            ...(ccMeta?.billingMultiplier !== undefined ? { billingMultiplier: ccMeta.billingMultiplier } : {}),
            ...(ccMeta?.limitDailyUsd !== undefined ? { limitDailyUsd: ccMeta.limitDailyUsd } : {}),
            ...(ccMeta?.limitMonthlyUsd !== undefined ? { limitMonthlyUsd: ccMeta.limitMonthlyUsd } : {}),
          })
        }
        const list = [...merged.values()]
        byHarness.dsh = list.length > 0 ? list : [defaultChannelForHarness('dsh', home)]
        continue
      }

      // Other harnesses (copilot, opencode, kimi, cursor)
      if (ccActive.length > 0) {
        byHarness[harness] = ccActive.map(ch => ({
          channelKey: makeChannelKey(harness, ch.id),
          harness,
          channelId: ch.id,
          label: ch.name || ch.id,
          isOfficial: ch.isOfficial,
          source: 'cc-switch',
          active: true,
          ...(ch.billingMultiplier !== undefined ? { billingMultiplier: ch.billingMultiplier } : {}),
          ...(ch.limitDailyUsd !== undefined ? { limitDailyUsd: ch.limitDailyUsd } : {}),
          ...(ch.limitMonthlyUsd !== undefined ? { limitMonthlyUsd: ch.limitMonthlyUsd } : {}),
          ...(ch.endpoint ? { endpoint: ch.endpoint } : {}),
        }))
      } else {
        byHarness[harness] = [defaultChannelForHarness(harness, home)]
      }
    }

    const snapshot: ResolvedChannelsSnapshot = {
      ccSwitchConnected,
      byHarness,
      zcodeModelToProvider: zcodeLocal.modelToProvider,
      zcodePrefixToProvider: zcodeLocal.prefixToProvider,
    }
    if (!observedProviders) {
      cached = { at: now, snapshot }
    }
    return snapshot
  }

  const resolveFromSnapshot = (
    query: { readonly harness: HarnessId; readonly provider?: string; readonly model?: string },
    snap: ResolvedChannelsSnapshot,
  ): ChannelDescriptor => {
    const channels = snap.byHarness[query.harness] ?? []
    const rawProvider = query.provider?.trim()
    const isGenericProvider = !rawProvider
      || rawProvider === 'default'
      || rawProvider === query.harness
      || rawProvider === `federated/${query.harness}`

    // Single-choice harness: active channel always wins (unless a specific non-generic provider matches).
    if (SINGLE_CHANNEL_HARNESSES.has(query.harness)) {
      if (!isGenericProvider) {
        const matched = channels.find(c => c.channelId === rawProvider || c.label.toLowerCase() === rawProvider.toLowerCase())
        if (matched) return matched
      }
      return channels[0] ?? defaultChannelForHarness(query.harness, home)
    }

    // ZCode: map model id or prefix (e.g. `sub2api/glm-5.3` or `bigmodel-coding-plan/GLM-5.4`) to providerId
    if (query.harness === 'zcode') {
      if (!isGenericProvider) {
        const direct = channels.find(c => c.channelId === rawProvider || c.label.toLowerCase() === rawProvider.toLowerCase())
        if (direct) return direct
      }
      const modelLower = query.model?.trim().toLowerCase()
      if (modelLower) {
        const mappedId = snap.zcodeModelToProvider.get(modelLower)
          ?? (modelLower.includes('/') ? snap.zcodePrefixToProvider.get(modelLower.slice(0, modelLower.indexOf('/'))) : undefined)
        if (mappedId) {
          const matched = channels.find(c => c.channelId === mappedId)
          if (matched) return matched
          return {
            channelKey: makeChannelKey('zcode', mappedId),
            harness: 'zcode',
            channelId: mappedId,
            label: humanizeProviderId(mappedId),
            isOfficial: isOfficialZcodeProviderId(mappedId),
            source: 'zcode-config',
            active: true,
          }
        }
        // Prefix heuristic even if catalog isn't cached yet
        if (modelLower.startsWith('bigmodel-coding-plan/') || modelLower.startsWith('bigmodel-start-plan/')) {
          const id = modelLower.startsWith('bigmodel-coding-plan/') ? 'dsh-plan-bigmodel-coding-plan' : 'account:bigmodel-start-plan'
          return channels.find(c => c.channelId === id) ?? {
            channelKey: makeChannelKey('zcode', id),
            harness: 'zcode',
            channelId: id,
            label: humanizeProviderId(id),
            isOfficial: true,
            source: 'zcode-config',
            active: true,
          }
        }
      }
      return channels[0] ?? defaultChannelForHarness('zcode', home)
    }

    // DSH and other multi-provider harnesses: match explicit provider id first
    if (!isGenericProvider && rawProvider) {
      const matched = channels.find(c =>
        c.channelId === rawProvider || c.channelId.toLowerCase() === rawProvider.toLowerCase() || c.label.toLowerCase() === rawProvider.toLowerCase(),
      )
      if (matched) return matched
      return {
        channelKey: makeChannelKey(query.harness, rawProvider),
        harness: query.harness,
        channelId: rawProvider,
        label: rawProvider,
        isOfficial: query.harness === 'dsh' ? false : false,
        source: 'default',
        active: true,
      }
    }

    return channels[0] ?? defaultChannelForHarness(query.harness, home)
  }

  return {
    discover: (opts) => buildSnapshot(opts?.force === true, opts?.observedProviders),
    resolveForRoute: async (query, snapshot) => {
      const snap = snapshot ?? await buildSnapshot(false)
      return resolveFromSnapshot(query, snap)
    },
    resolveForRouteSync: (query) => {
      if (cached) return resolveFromSnapshot(query, cached.snapshot)
      // Lightweight synchronous fallback before first async discovery finishes
      if (query.harness === 'zcode') {
        const zc = readZcodeLocalDiscovery(deps.dataRoot)
        const fakeSnap: ResolvedChannelsSnapshot = {
          ccSwitchConnected: false,
          byHarness: {
            ...Object.fromEntries(HARNESS_IDS.map(id => [id, [defaultChannelForHarness(id, home)]])),
            zcode: zc.channels.length > 0 ? zc.channels : [defaultChannelForHarness('zcode', home)],
          } as Record<HarnessId, readonly ChannelDescriptor[]>,
          zcodeModelToProvider: zc.modelToProvider,
          zcodePrefixToProvider: zc.prefixToProvider,
        }
        return resolveFromSnapshot(query, fakeSnap)
      }
      if (query.harness === 'dsh' && query.provider?.trim()) {
        const prov = query.provider.trim()
        return {
          channelKey: makeChannelKey('dsh', prov),
          harness: 'dsh',
          channelId: prov,
          label: prov,
          isOfficial: false,
          source: 'default',
          active: true,
        }
      }
      return defaultChannelForHarness(query.harness, home)
    },
    onChanged: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    invalidate: () => {
      cached = undefined
    },
    dispose: () => {
      offCcSwitch?.()
      offCcSwitch = undefined
      listeners.clear()
      cached = undefined
    },
  }
}
