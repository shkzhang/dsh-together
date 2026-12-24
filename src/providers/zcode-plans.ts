/**
 * ZCode plan bridge: the desktop app stores every authenticated plan as an
 * active provider entry — endpoint and api key in plain JSON under
 * `<home>/v2/config.json`, plan availability in `coding-plan-cache.json`, and
 * the picker's selection in `setting.json`. This module turns those entries
 * into personal-provider rules (the one provider class a standalone
 * app-server instantiates on its own) and merges them with the user's own
 * personal providers into a DSH-managed config file, so official plan models
 * become selectable without touching any ZCode-owned file.
 * @module dsh-federated-harness/providers/zcode-plans
 */

import { readFile, rename, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

type JsonObject = Record<string, unknown>

function object(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** One plan the bridge exposes, reduced to a personal-provider rule. */
export interface ZcodePlanRule {
  readonly rule: JsonObject
  /** The plan the ZCode picker currently points at. */
  readonly current: boolean
}

/** api transport per materialized provider kind, as the product writes them. */
const KIND_API_TYPES: Record<string, string> = {
  anthropic: 'anthropic-messages',
  openai: 'openai-responses',
}

// Legacy coding-plan entries represent personal subscriptions, not team plans.
const ACCOUNT_PROVIDER_IDS = new Map([
  ['builtin:bigmodel-coding-plan', 'account:bigmodel-individual-coding-plan'],
  ['builtin:zai-coding-plan', 'account:zai-individual-coding-plan'],
  ['builtin:bigmodel-start-plan', 'account:bigmodel-start-plan'],
  ['builtin:zai-start-plan', 'account:zai-start-plan'],
])

function accountPlanModels(registry: unknown, entryId: string): readonly string[] | undefined {
  const providerId = ACCOUNT_PROVIDER_IDS.get(entryId)
  if (providerId === undefined) return undefined
  const config = object(object(registry)?.config)
  const providers = object(config?.providerConfigRules)?.providerRules
  if (!Array.isArray(providers)) return undefined
  const provider = providers.map(object).find(rule => rule?.providerId === providerId)
  const models = object(provider?.config)?.builtinModelIds
  if (!Array.isArray(models) || !models.every((id): id is string => text(id) !== undefined)) return undefined
  const overrides = object(config?.modelConfigRules)?.builtinProviderModelRules
  const disabled = new Set<string>()
  if (Array.isArray(overrides)) {
    for (const entry of overrides) {
      const rule = object(entry)
      const modelId = text(rule?.modelId)
      if (rule?.providerId === providerId && modelId !== undefined && object(rule.config)?.enabled === false) {
        disabled.add(modelId)
      }
    }
  }
  return [...new Set(models)].filter(id => !disabled.has(id))
}

/**
 * Reduce the active provider config into plan rules. A plan qualifies when
 * its entry is enabled, carries an api key, and the plan cache marks it
 * available or does not record its status. The matched account registry
 * supplies model ids when present; older registries keep the legacy list.
 * The provider id is `dsh-plan-<plan>` so the user's own rules can
 * never collide by accident, and the entry the ZCode picker points at is
 * flagged {@link ZcodePlanRule.current}.
 * @param activeConfig - parsed `config.json` of the ZCode installation.
 * @param planCache - parsed `coding-plan-cache.json`.
 * @param familySelection - parsed `modelProviderFamilySelectedKeys`.
 * @param registry - parsed built-in provider registry used by the child.
 * @returns one rule per qualifying plan, in config order, current first.
 */
export function zcodePlanRules(
  activeConfig: unknown,
  planCache: unknown,
  familySelection: unknown,
  registry?: unknown,
): readonly ZcodePlanRule[] {
  const providers = object(object(activeConfig)?.provider)
  const availability = object(object(object(planCache)?.entryStatus)?.items)
  const selected = object(familySelection) ?? {}
  const rows: { rule: JsonObject; current: boolean; order: number }[] = []
  for (const [entryId, entry] of Object.entries(providers ?? {})) {
    if (!entryId.startsWith('builtin:') || !entryId.endsWith('-plan')) continue
    const plan = object(entry)
    if (plan?.enabled !== true) continue
    const options = object(plan.options)
    const apiKey = text(options?.apiKey)
    const baseURL = text(options?.baseURL)
    const kind = text(plan.kind)
    const apiType = kind === undefined ? undefined : KIND_API_TYPES[kind]
    if (apiKey === undefined || baseURL === undefined || apiType === undefined) continue
    // The runtime signs model requests with the plan credential and requires
    // the `<id>.<secret>` form ("Client signing credential must contain one
    // separator"). Plan entries holding other credential shapes — the gateway
    // plans, whose endpoints also demand challenge headers a static key
    // cannot satisfy — cannot be bridged and are skipped.
    if (apiKey.split('.').length !== 2) continue
    const status = object(availability?.[entryId])?.status
    if (status !== undefined && status !== 'available') continue
    const models = accountPlanModels(registry, entryId) ?? Object.keys(object(plan.models) ?? {})
    if (models.length === 0) continue
    // The picker writes `<planKind>:<entryId>`; the entry id is the tail.
    const current = Object.values(selected).some(value => {
      const tail = typeof value === 'string' ? value.slice(value.indexOf(':') + 1) : ''
      return tail === entryId
    })
    const providerId = `dsh-plan-${entryId.slice('builtin:'.length)}`
    // Named from the entry id, not the product's own `name` field: the start
    // plan's stored name also reads "Coding Plan", which would collide with
    // the coding plan's rows in the slug the catalog derives from the name.
    const providerName = entryId.slice('builtin:'.length)
      .split('-').map(word => word === '' ? word : word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
    rows.push({
      current,
      order: current ? 0 : 1,
      rule: {
        providerId,
        providerName,
        config: {
          group: 'standard-personal',
          access: { type: 'api-key', apiKey },
          // The personal-rule schema spells the endpoint `baseUrl` (the active
          // config's `baseURL` shape does not parse here).
          api: { type: apiType, baseUrl: baseURL },
          personalModelIds: models,
          modelOrder: models,
        },
      },
    })
  }
  return rows.sort((left, right) => left.current !== right.current
    ? (left.current ? -1 : 1)
    : left.order - right.order)
    .map(({ rule, current }) => ({ rule, current }))
}

/**
 * Merge plan rules into the user's own personal provider config. The user's
 * rules are copied first and win on id collisions, so a hand-written
 * `dsh-plan-*` rule always overrides the bridge.
 * @param userConfig - parsed `provider_config.json`, or undefined when absent.
 * @param planRules - rules synthesized by {@link zcodePlanRules}.
 * @returns the managed config document, or undefined when there is nothing to
 * merge and no user config to copy.
 */
export function zcodeManagedProviderConfig(
  userConfig: unknown,
  planRules: readonly ZcodePlanRule[],
): JsonObject | undefined {
  const base = object(userConfig) ?? { schemaVersion: 1 }
  const config = object(base.config) ?? {}
  const ruleContainer = object(config.providerConfigRules) ?? {}
  const existing = Array.isArray(ruleContainer.providerRules) ? ruleContainer.providerRules : []
  const knownIds = new Set(existing.flatMap(rule => {
    const id = text(object(rule)?.providerId)
    return id === undefined ? [] : [id]
  }))
  const merged = [...existing]
  for (const { rule } of planRules) {
    const id = text(object(rule)?.providerId)
    if (id === undefined || knownIds.has(id)) continue
    knownIds.add(id)
    merged.push(rule)
  }
  return {
    ...base,
    schemaVersion: typeof base.schemaVersion === 'number' ? base.schemaVersion : 1,
    config: { ...config, providerConfigRules: { ...ruleContainer, providerRules: merged } },
  }
}

/** Path of the DSH-managed merged provider config. */
export function zcodeManagedProviderConfigPath(dshHome: string): string {
  return join(dshHome, 'federated-harness', 'zcode-provider-config.json')
}

/**
 * Write the managed config when its content changed, so repeated spawns do
 * not touch the file needlessly. The destination directory is created as
 * needed and the write is atomic (temporary file + rename).
 * @param path - destination of the managed config.
 * @param config - the merged document.
 * @returns whether the file content changed.
 */
export async function writeZcodeManagedProviderConfig(path: string, config: JsonObject): Promise<boolean> {
  const serialized = `${JSON.stringify(config, null, 2)}\n`
  let previous: string | undefined
  try {
    previous = await readFile(path, 'utf8')
  } catch {
    previous = undefined
  }
  if (previous === serialized) return false
  const { mkdir } = await import('node:fs/promises')
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, serialized)
  await rename(temporary, path)
  return true
}

/**
 * Read the user's personal provider config, or undefined when it does not
 * exist or does not parse — the bridge never fails a turn over it.
 * @param home - root of the ZCode installation.
 * @returns the parsed config.
 */
export async function readZcodeUserProviderConfig(home: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(join(home, 'v2', 'provider_config.json'), 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Version of the installed ZCode desktop app whose bundle carries the agent
 * core, read from its Info.plist. Reporting this version is factual
 * provenance: the spawned runtime is extracted from exactly that app.
 * @param binary - absolute path of the `zcode.cjs` entrypoint.
 * @returns the desktop app version, or undefined when the plist is absent.
 */
export function zcodeDesktopAppVersion(binary: string): string | undefined {
  // The core lives at <bundle>/Contents/Resources/glm/zcode.cjs; slice at the
  // bundle boundary instead of splitting on separators, which would drop the
  // absolute path's leading empty segment.
  const markerMatch = /[\\/]Contents[\\/]/u.exec(binary)
  const markerIndex = markerMatch?.index ?? -1
  if (markerIndex <= 0) return undefined
  const plist = join(binary.slice(0, markerIndex), 'Contents', 'Info.plist')
  let source: string
  try {
    source = readFileSync(plist, 'utf8')
  } catch {
    return undefined
  }
  const match = /CFBundleShortVersionString\s*<\/key>\s*<string>([^<]+)<\/string>/u.exec(source)
  return match?.[1]?.trim() || undefined
}

/** DSH deployment home, mirroring the auto-approve store's resolution. */
export function zcodeDshHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolveHome(env.DSH_HOME ?? join(homedir(), '.dsh'))
}

function resolveHome(path: string): string {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}
