/** Optional DSH management Remote; each operation resolves the currently mounted services. */
import type { ReactNode } from 'react'
import { DESKTOP_RUNTIME_PATH_HEADER } from '../invocations.ts'
import {
  PLUGIN_PACKAGE_NAME,
  PLUGIN_RELEASE_AGE_EXEMPT_ROUTE,
  PLUGIN_RELEASE_AGE_DIAGNOSE_ROUTE,
  PLUGIN_RELEASES_ROUTE,
  comparePluginVersions,
  isPrereleaseVersion,
  normalizePluginVersion,
  parseReleaseAgeFailure,
  pluginReleaseCatalogSchema,
  pluginUpdateState,
  releaseAgeExemptResponseSchema,
  releaseAgeDiagnosisSchema,
  type PluginReleaseCatalog,
  type PluginReleaseEntry,
  type ReleaseAgeExemptEntry,
  type ReleaseAgeExemptResponse,
  type ReleaseAgeFailureInfo,
} from '../plugin-update-contract.ts'
import {
  CURATED_EXTENSIONS,
  EXTENSION_COMPAT_MANIFEST,
  formatExtensionCompatRange,
  isExtensionVersionAboveRange,
  isExtensionVersionBelowMin,
  isExtensionVersionCompatible,
  selectCompatibleExtensionCandidate,
  type ExtensionCompatRule,
} from '../extension-compat.ts'
import type { ExtensionSettingsSource, TogetherExtensionSettingsOwnerProps } from './extension-settings-contract.ts'

export {
  EXTENSION_COMPAT_MANIFEST,
  formatExtensionCompatRange,
  isExtensionVersionAboveRange,
  isExtensionVersionBelowMin,
  isExtensionVersionCompatible,
  selectCompatibleExtensionCandidate,
  type ExtensionCompatRule,
}

export const extensions = CURATED_EXTENSIONS
export type Extension = typeof extensions[number]
type Reply<T> = Promise<{ ok: true; value: T } | { ok: false; error: { message: string } }>
const published = {
  'dsh-orbit': '@harness-together/orbit',
  'dsh-cc-switch': '@harness-together/cc-switch',
  'dsh-side-chat': '@harness-together/side-chat',
  'dsh-smart-titles': '@harness-together/smart-titles',
  'dsh-goal-plus': '@harness-together/goal-plus',
  'dsh-intelligent-ui': '@harness-together/intelligent-ui',
  'dsh-style-plus': '@harness-together/style-plus',
  'dsh-rewind': '@harness-together/rewind',
  'dsh-remote-ssh': '@harness-together/remote-ssh',
} as const

/** Return the published npm package name for a curated Harness Together extension. */
export function publishedPackageName(name: Extension): string {
  return published[name]
}

/** Return whether a curated extension is gated behind the Experimental features switch. */
export function isExperimentalExtension(name: Extension): boolean {
  return name === 'dsh-orbit' || name === 'dsh-cc-switch'
}

export const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org/'
export const NPM_MIRROR_REGISTRY = 'https://registry.npmmirror.com/'
const npmRegistry = OFFICIAL_NPM_REGISTRY
const npmMirror = NPM_MIRROR_REGISTRY

const VERSION_HISTORY_STORAGE_KEY = 'dsh-together:version-history'
const BETA_CHANNEL_STORAGE_KEY = 'dsh-together:include-beta-updates'

export type LocalizedText = string | Readonly<Record<string, string>>

export interface BundleLocalizedMeta {
  readonly title?: LocalizedText
  readonly description?: LocalizedText
  readonly icon?: string
  readonly error?: string
}

export interface Bundle {
  name: string; enabled: boolean; version?: string; source?: string; update?: 'registry' | 'git'
  description?: string; meta?: BundleLocalizedMeta
  readOnlyReason?: string; error?: { code: string; diagnostic?: string }
}
export interface Change {
  application: string
  changed?: boolean
  error?: { code: string; diagnostic?: string }
  pendingBuilds?: readonly string[]
  failedAt?: string
  registries?: readonly (string | null)[]
}
export interface HostVersionEntry {
  version: string; bundle: boolean; prerelease: boolean; incompatible?: object; deprecated?: string
  publishedAt?: string; tags?: readonly string[]
}
export type VersionList =
  | { status: 'refused'; reason: string }
  | { status: 'listed'; registry: string | null; installed: string; versions: HostVersionEntry[] }
export interface UpdateReply { from?: string; to?: string; step?: string; result: Change; restore?: Change }

export type PluginUpdateStep = 'checking' | 'removing' | 'installing' | 'restoring'
export type PluginInstallPhase = 'installing' | 'cancelling' | 'applying'
export interface PluginUpdateProgress {
  readonly requestId: string
  readonly step: PluginUpdateStep
}
export interface PluginInstallProgress {
  readonly requestId: string
  readonly phase: PluginInstallPhase
  readonly attempt?: { readonly registry: string | null; readonly index: number; readonly total: number }
}
export interface PluginInstallLogChunk {
  readonly requestId?: string
  readonly jobId: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly stream: 'stdout' | 'stderr'
  readonly text: string
  readonly exitCode?: number | null
}

/** DSH can emit `pnpm remove <name>` without a request id, even during a managed upgrade. */
export function matchesPluginLog(chunk: PluginInstallLogChunk, requestId: string, packageName: string): boolean {
  if (chunk.requestId) return chunk.requestId === requestId
  return chunk.argv.some(arg => arg === packageName || arg.startsWith(`${packageName}@`))
}

export interface PluginManagerEventHandlers {
  readonly onUpdateState?: (progress: PluginUpdateProgress) => void
  readonly onInstallState?: (progress: PluginInstallProgress) => void
  readonly onInstallLog?: (chunk: PluginInstallLogChunk) => void
}
export type SubscribePluginManagerEvents = (handlers: PluginManagerEventHandlers) => () => void

export interface Manager {
  listBundles(options?: { readonly names?: readonly string[] }): Reply<Bundle[]>
  setBundleEnabled?(name: string, enabled: boolean): Reply<Change>
  inspect?(spec: string, options: object, signal: AbortSignal): Reply<{ status: string; problem?: string; reason?: string; registry?: string | null; kind?: string; name?: string; version?: string; bundle?: boolean; description?: string }>
  installBundle?(spec: string, options: { registry?: string | null; saveExact?: boolean; enabled: boolean; requestId: string; expected?: { name: string; version: string }; approvedBuilds?: readonly string[] }): Reply<Change>
  removeBundle?(name: string): Reply<Change>
  cancelInstall?(requestId: string): Reply<{ status: 'not-running' | 'cancelled' | 'too-late' }>
  listVersions?(name: string, options: { registry?: string | null }): Reply<VersionList>
  updateBundle?(name: string, version: string, options: { registry: string | null; requestId: string; approvedBuilds?: readonly string[] }): Reply<UpdateReply>
}
interface Inventory { list(): Reply<{ managementAvailable: boolean }> }
export interface ExtensionActions {
  loadExtensions?: () => Promise<{ manager: Manager; bundles: Bundle[] }>
  resolveLocalizedText?: (text: LocalizedText) => string
  subscribePluginEvents?: SubscribePluginManagerEvents
  openPlugins?: () => void
  openPluginBundle?: (packageName: string) => void
  extensionSettings?: ExtensionSettingsSource
  renderExtensionSettings?: (entryKey: string, owner: TogetherExtensionSettingsOwnerProps) => ReactNode
}

async function unwrap<T>(answer: Reply<T>) {
  const result = await answer
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

/** Call `pluginManager.listBundles` across DSH 0.2.2 (0 args) and 0.3.0+ (1 optional options arg). */
async function callListBundles(manager: Manager): Promise<Bundle[]> {
  try {
    return await unwrap(manager.listBundles({}))
  } catch (error) {
    if (error instanceof Error && /expected 0 argument/u.test(error.message)) {
      return await unwrap(manager.listBundles())
    }
    throw error
  }
}

/** Read optional namespaces without making plugin management a startup dependency. */
export async function listExtensions(get: (key: string) => unknown) {
  const inventory = get('remote.pluginInventory') as Inventory | undefined
  if (inventory && !(await unwrap(inventory.list())).managementAvailable) throw new Error('management-unavailable')
  const manager = get('remote.pluginManager') as Manager | undefined
  if (!manager?.listBundles) throw new Error('remote.pluginManager')
  return { manager, bundles: await callListBundles(manager) }
}

/** Prefer scoped releases. Unscoped registry packages belong to other publishers. */
export function findExtension(bundles: readonly Bundle[], name: Extension) {
  return bundles.find(item => item.name === published[name]) ?? bundles.find(item => item.name === name && !item.update && /^(link:|file:|\/|[A-Za-z]:[\\/])/u.test(item.source ?? ''))
}

export type Plan = { name: Extension; packageName: string; version: string; newerRequiresTogetherUpdate?: string } & (
  { kind: 'install'; spec: string; registry?: string; description?: string } |
  { kind: 'update'; registry: string | null; installed: string; source: string | undefined })

export interface InstalledRegistryExtensionInfo {
  readonly name: Extension
  readonly packageName: string
  readonly version?: string
  readonly source?: string
  readonly minVersion: string
  readonly outdated: boolean
}

/** Return curated extensions installed from npm registry (skipping local link/path dev installs). */
export function findInstalledRegistryExtensions(bundles: readonly Bundle[]): InstalledRegistryExtensionInfo[] {
  const result: InstalledRegistryExtensionInfo[] = []
  for (const name of extensions) {
    const bundle = findExtension(bundles, name)
    if (!bundle || bundle.name !== published[name] || bundle.update !== 'registry' || bundle.readOnlyReason) continue
    result.push({
      name,
      packageName: bundle.name,
      ...(bundle.version ? { version: bundle.version } : {}),
      ...(bundle.source ? { source: bundle.source } : {}),
      minVersion: EXTENSION_COMPAT_MANIFEST[name].minVersion,
      outdated: isExtensionVersionBelowMin(name, bundle.version),
    })
  }
  return result
}

/** Return installed registry companion extensions whose version is older than Together's `minVersion`. */
export function findOutdatedInstalledExtensions(bundles: readonly Bundle[]): InstalledRegistryExtensionInfo[] {
  return findInstalledRegistryExtensions(bundles).filter(item => item.outdated)
}

async function listRegistryVersionsWithFallback(
  manager: Manager,
  packageName: string,
  preferredRegistry?: string | null,
): Promise<Extract<VersionList, { status: 'listed' }> | undefined> {
  if (!manager.listVersions) return undefined
  const attempts: Array<string | null | undefined> = []
  if (preferredRegistry !== undefined) {
    attempts.push(preferredRegistry)
  } else {
    attempts.push(npmRegistry)
  }
  if (!attempts.includes(npmMirror)) attempts.push(npmMirror)
  if (!attempts.includes(undefined)) attempts.push(undefined)

  for (const reg of attempts) {
    try {
      const opts = reg === undefined ? {} : { registry: reg }
      const list = await unwrap(manager.listVersions(packageName, opts))
      if (list.status === 'listed') return list
    } catch {
      // Try next registry fallback.
    }
  }
  return undefined
}

/**
 * Inspect the scoped package and pin the highest compatible version shown to the user.
 * For tightly coupled extensions with an exclusive upper bound (`maxExclusiveVersion`),
 * resolves the highest compatible stable release inside this Together version's contract band
 * before inspecting it, so an older Together never installs an extension minor that requires
 * newer Host APIs.
 */
export async function inspectPublished(manager: Manager, name: Extension, signal: AbortSignal): Promise<Plan> {
  const packageName = published[name]
  if (!manager.inspect) throw new Error('management-unavailable')

  let targetSpec: string = packageName
  let preferredRegistry: string | undefined
  let newerRequiresTogetherUpdate: string | undefined

  const compatRule = EXTENSION_COMPAT_MANIFEST[name]
  if (compatRule.maxExclusiveVersion && manager.listVersions) {
    const listed = await listRegistryVersionsWithFallback(manager, packageName)
    if (listed && !signal.aborted) {
      const { best, blockedNewer } = selectCompatibleExtensionCandidate(name, listed.versions, {
        enforceUpperBound: true,
      })
      if (best) {
        targetSpec = `${packageName}@${best.version}`
        const normalizedListedReg = listed.registry?.replace(/\/?$/u, '/')
        if (normalizedListedReg === npmRegistry || normalizedListedReg === npmMirror) {
          preferredRegistry = normalizedListedReg
        }
      }
      if (blockedNewer) {
        newerRequiresTogetherUpdate = blockedNewer.version
      }
    }
  }

  const primaryReg = preferredRegistry ?? npmRegistry
  const fallbackReg = primaryReg === npmMirror ? npmRegistry : npmMirror
  const first = await unwrap(manager.inspect(targetSpec, { registry: primaryReg }, signal))
  const info = first.status === 'refused' && first.problem === 'network' && !signal.aborted
    ? await unwrap(manager.inspect(targetSpec, { registry: fallbackReg }, signal))
    : first
  const registry = info.registry?.replace(/\/?$/u, '/')
  if (info.status !== 'accepted' || info.kind !== 'registry' || !info.bundle || info.name !== packageName || !info.version || !/^\d+\.\d+\.\d+$/u.test(info.version) || (registry !== npmRegistry && registry !== npmMirror)) {
    throw new Error(info.reason ?? `expected ${packageName}`)
  }
  return {
    name,
    packageName,
    kind: 'install',
    spec: `${packageName}@${info.version}`,
    registry,
    version: info.version,
    ...(info.description ? { description: info.description } : {}),
    ...(newerRequiresTogetherUpdate ? { newerRequiresTogetherUpdate } : {}),
  }
}

/** Local directories can contain a legacy or scoped build. */
export async function inspectLocal(manager: Manager, name: Extension, path: string, signal: AbortSignal): Promise<Plan> {
  const spec = path.trim()
  if (!manager.inspect || !/^(?:\/|[A-Za-z]:[\\/])/u.test(spec)) throw new Error('absolute-path-required')
  const info = await unwrap(manager.inspect(spec, {}, signal))
  if (info.status !== 'accepted' || info.kind !== 'path' || !info.bundle || (info.name !== name && info.name !== published[name]) || !info.version) {
    throw new Error(info.reason ?? `expected ${name}`)
  }
  return { name, packageName: info.name, kind: 'install', spec, version: info.version, ...(info.description && { description: info.description }) }
}

export type ExtensionUpdateCheck =
  | { readonly status: 'update'; readonly plan: Extract<Plan, { kind: 'update' }>; readonly blockedNewerVersion?: string }
  | { readonly status: 'up-to-date'; readonly blockedNewerVersion?: string }

/**
 * Inspect registry versions for an installed companion extension while respecting
 * this Together release's compatibility upper bound (`maxExclusiveVersion`).
 */
export async function checkUpdateDetailed(
  manager: Manager,
  name: Extension,
  bundle: Bundle,
  options?: { readonly enforceUpperBound?: boolean; readonly registry?: string | null },
): Promise<ExtensionUpdateCheck> {
  if (bundle.name !== published[name] || bundle.update !== 'registry' || !manager.listVersions) throw new Error('not-updatable')
  const listOpts = options?.registry !== undefined ? { registry: options.registry } : {}
  const list = await unwrap(manager.listVersions(bundle.name, listOpts))
  if (list.status === 'refused') throw new Error(list.reason)
  const installedVersion = list.installed || bundle.version
  const { best, blockedNewer } = selectCompatibleExtensionCandidate(name, list.versions, {
    ...(installedVersion ? { installed: installedVersion } : {}),
    enforceUpperBound: options?.enforceUpperBound !== false,
  })
  if (!best) {
    return {
      status: 'up-to-date',
      ...(blockedNewer ? { blockedNewerVersion: blockedNewer.version } : {}),
    }
  }
  return {
    status: 'update',
    plan: {
      name,
      packageName: bundle.name,
      kind: 'update',
      version: best.version,
      registry: list.registry,
      installed: list.installed,
      source: bundle.source,
      ...(blockedNewer ? { newerRequiresTogetherUpdate: blockedNewer.version } : {}),
    },
    ...(blockedNewer ? { blockedNewerVersion: blockedNewer.version } : {}),
  }
}

/** Select a stable compatible release only for a registry installation identified by DSH. */
export async function checkUpdate(manager: Manager, name: Extension, bundle: Bundle): Promise<Plan | undefined> {
  const checked = await checkUpdateDetailed(manager, name, bundle)
  return checked.status === 'update' ? checked.plan : undefined
}

export interface SyncExtensionItemResult {
  readonly name: Extension
  readonly packageName: string
  readonly status: 'updated' | 'restart-required' | 'up-to-date' | 'skipped-local' | 'cancelled' | 'failed'
  readonly fromVersion?: string
  readonly toVersion?: string
  readonly blockedNewerVersion?: string
  readonly detail?: string
  readonly releaseAgeFailure?: ReleaseAgeFailureInfo
}

export interface SyncExtensionProgress {
  readonly name: Extension
  readonly index: number
  readonly total: number
  readonly phase: 'checking' | 'updating'
  readonly toVersion?: string
}

export interface SyncInstalledExtensionsResult {
  readonly items: readonly SyncExtensionItemResult[]
  readonly updatedCount: number
  readonly upToDateCount: number
  readonly skippedLocalCount: number
  readonly failedCount: number
  readonly restartRequired: boolean
  readonly releaseAgeEntries: readonly ReleaseAgeExemptEntry[]
}

/**
 * Synchronize all installed registry-managed companion extensions in one pass.
 * - Uninstalled extensions are never installed.
 * - Local `link:` / `file:` dev installs are never modified (`skipped-local`).
 * - When `enforceUpperBound` is `true` (default, used inside ExtensionsPanel for the
 *   running Together), tightly coupled extensions stay inside this Together release's
 *   compatibility band.
 * - When `enforceUpperBound` is `false` (used right after upgrading Together to a newer
 *   version inside the self-update modal), installed extensions update to their latest
 *   stable DSH-compatible release so the user only restarts DSH once.
 */
export async function syncInstalledExtensions(
  load: ExtensionActions['loadExtensions'],
  options?: {
    readonly enforceUpperBound?: boolean
    readonly onlyBelowMin?: boolean
    readonly onlyNames?: readonly Extension[]
    readonly registryOverride?: string | null
    readonly onProgress?: (progress: SyncExtensionProgress) => void
  },
): Promise<SyncInstalledExtensionsResult> {
  if (!load) throw new Error('management-unavailable')
  const { manager, bundles } = await load()
  const allowedNames = options?.onlyNames ? new Set(options.onlyNames) : undefined
  const enforceUpperBound = options?.enforceUpperBound !== false
  const items: SyncExtensionItemResult[] = []

  const targets: Array<{ name: Extension; bundle: Bundle }> = []
  for (const name of extensions) {
    if (allowedNames && !allowedNames.has(name)) continue
    const bundle = findExtension(bundles, name)
    if (!bundle) continue
    if (bundle.name !== published[name] || bundle.update !== 'registry' || bundle.readOnlyReason) {
      items.push({
        name,
        packageName: bundle.name,
        status: 'skipped-local',
        ...(bundle.version ? { fromVersion: bundle.version } : {}),
      })
      continue
    }
    if (options?.onlyBelowMin && !isExtensionVersionBelowMin(name, bundle.version)) {
      continue
    }
    targets.push({ name, bundle })
  }

  for (let idx = 0; idx < targets.length; idx++) {
    const { name, bundle } = targets[idx]!
    options?.onProgress?.({ name, index: idx + 1, total: targets.length, phase: 'checking' })
    if (!manager.listVersions || !manager.updateBundle) {
      items.push({
        name,
        packageName: bundle.name,
        status: 'failed',
        ...(bundle.version ? { fromVersion: bundle.version } : {}),
        detail: 'management-unavailable',
      })
      continue
    }

    const listed = await listRegistryVersionsWithFallback(
      manager,
      bundle.name,
      options?.registryOverride,
    )
    if (!listed) {
      items.push({
        name,
        packageName: bundle.name,
        status: 'failed',
        ...(bundle.version ? { fromVersion: bundle.version } : {}),
        detail: 'list-versions-unavailable',
      })
      continue
    }

    const installed = listed.installed || bundle.version || ''
    const { best, blockedNewer } = selectCompatibleExtensionCandidate(name, listed.versions, {
      installed,
      enforceUpperBound,
    })
    if (!best) {
      items.push({
        name,
        packageName: bundle.name,
        status: 'up-to-date',
        ...(installed ? { fromVersion: installed } : {}),
        ...(blockedNewer ? { blockedNewerVersion: blockedNewer.version } : {}),
      })
      continue
    }

    options?.onProgress?.({
      name,
      index: idx + 1,
      total: targets.length,
      phase: 'updating',
      toVersion: best.version,
    })

    const plan: Extract<Plan, { kind: 'update' }> = {
      name,
      packageName: bundle.name,
      kind: 'update',
      version: best.version,
      registry: listed.registry,
      installed: listed.installed,
      source: bundle.source,
    }
    try {
      const outcome = await applyExtensionDetailed(load, plan, {
        ...(options?.registryOverride !== undefined ? { registryOverride: options.registryOverride } : {}),
      })
      if (outcome.status === 'applied' || outcome.status === 'restart-required') {
        items.push({
          name,
          packageName: bundle.name,
          status: outcome.status === 'restart-required' ? 'restart-required' : 'updated',
          ...(installed ? { fromVersion: installed } : {}),
          toVersion: best.version,
          ...(blockedNewer ? { blockedNewerVersion: blockedNewer.version } : {}),
        })
      } else if (outcome.status === 'cancelled') {
        items.push({
          name,
          packageName: bundle.name,
          status: 'cancelled',
          ...(installed ? { fromVersion: installed } : {}),
          toVersion: best.version,
        })
      } else {
        items.push({
          name,
          packageName: bundle.name,
          status: 'failed',
          ...(installed ? { fromVersion: installed } : {}),
          toVersion: best.version,
          ...(outcome.detail ? { detail: outcome.detail } : {}),
          ...(outcome.releaseAgeFailure ? { releaseAgeFailure: outcome.releaseAgeFailure } : {}),
        })
      }
    } catch (error) {
      items.push({
        name,
        packageName: bundle.name,
        status: 'failed',
        ...(installed ? { fromVersion: installed } : {}),
        toVersion: best.version,
        detail: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const releaseAgeMap = new Map<string, ReleaseAgeExemptEntry>()
  for (const item of items) {
    if (item.releaseAgeFailure) {
      for (const pkg of item.releaseAgeFailure.packages) {
        releaseAgeMap.set(`${pkg.name}@${pkg.version}`, { name: pkg.name, version: pkg.version })
      }
    }
  }

  return {
    items,
    updatedCount: items.filter(i => i.status === 'updated' || i.status === 'restart-required').length,
    upToDateCount: items.filter(i => i.status === 'up-to-date').length,
    skippedLocalCount: items.filter(i => i.status === 'skipped-local').length,
    failedCount: items.filter(i => i.status === 'failed' || i.status === 'cancelled').length,
    restartRequired: items.some(i => i.status === 'restart-required'),
    releaseAgeEntries: [...releaseAgeMap.values()],
  }
}

export interface ExtensionApplyOutcome {
  readonly status: 'applied' | 'restart-required' | 'cancelled' | 'failed'
  readonly detail?: string
  readonly restoredFrom?: string
  readonly releaseAgeFailure?: ReleaseAgeFailureInfo
}

/**
 * Recheck the profile before applying a confirmed extension operation, exposing requestId,
 * rollback status, and cancellation cleanly for rich progress UIs.
 */
export async function applyExtensionDetailed(
  load: ExtensionActions['loadExtensions'],
  action: Plan | { kind: 'toggle'; name: Extension; packageName: string; enabled: boolean },
  options?: { readonly requestId?: string; readonly registryOverride?: string | null },
): Promise<ExtensionApplyOutcome> {
  if (!load) throw new Error('management-unavailable')
  const { manager, bundles } = await load()
  const name = action.packageName
  const current = findExtension(bundles, action.name)
  if (current && current.name !== name) throw new Error('profile-changed')
  const requestId = options?.requestId ?? crypto.randomUUID()
  if (action.kind === 'toggle' && current && !current.readOnlyReason && manager.setBundleEnabled) {
    const change = await unwrap(manager.setBundleEnabled(name, action.enabled))
    if (change.application === 'applied' || change.application === 'restart-required') {
      return { status: change.application }
    }
    return { status: 'failed', detail: change.error?.diagnostic ?? change.error?.code ?? change.application }
  }
  if (action.kind === 'install' && !current && !bundles.some(item => item.name === name) && manager.installBundle) {
    const registry = options?.registryOverride !== undefined ? options.registryOverride : action.registry
    // Omit `expected` (matching DSH's official Plugin Manager UI): DSH's `expected` guard
    // rolls back the install with `unexpected-package` whenever `pnpm add` reconciles any
    // unrelated direct dependency in the profile, causing the first install to fail and the
    // second install (after rollback's repair `pnpm install`) to succeed. Registry specs are
    // already pinned to an exact version with `saveExact: true`, and DSH still validates the
    // installed bundle manifest, compatibility, and overlay patches.
    const change = await unwrap(manager.installBundle(action.spec, {
      ...(registry ? { registry, saveExact: true } : action.registry ? { saveExact: true } : {}),
      enabled: false,
      requestId,
    }))
    if (change.application === 'applied' || change.application === 'restart-required' || change.application === 'cancelled') {
      return { status: change.application }
    }
    const detail = change.error?.diagnostic ?? change.error?.code ?? change.application
    const releaseAgeFailure = parseReleaseAgeFailure(detail)
    return { status: 'failed', detail, ...(releaseAgeFailure ? { releaseAgeFailure } : {}) }
  }
  if (action.kind === 'update' && name === published[action.name] && current?.update === 'registry' && !current.readOnlyReason && current.version === action.installed && current.source === action.source && manager.updateBundle) {
    const registry = options?.registryOverride !== undefined ? options.registryOverride : action.registry
    const reply = await unwrap(manager.updateBundle(name, action.version, { registry, requestId }))
    const change = reply.result
    if (change.application === 'applied' || change.application === 'restart-required') {
      return { status: change.application }
    }
    const restored = reply.restore?.application === 'applied' || reply.restore?.application === 'restart-required'
    if (change.application === 'cancelled') {
      return { status: 'cancelled', ...(restored ? { restoredFrom: reply.from || action.installed } : {}) }
    }
    const detail = change.error?.diagnostic ?? change.error?.code ?? change.application
    const releaseAgeFailure = parseReleaseAgeFailure(detail)
    return {
      status: 'failed',
      detail,
      ...(restored ? { restoredFrom: reply.from || action.installed } : {}),
      ...(releaseAgeFailure ? { releaseAgeFailure } : {}),
    }
  }
  throw new Error('profile-changed')
}

/** Recheck the profile before applying a confirmed operation (legacy throwing helper). */
export async function applyExtension(load: ExtensionActions['loadExtensions'], action: Plan | { kind: 'toggle'; name: Extension; packageName: string; enabled: boolean }) {
  const outcome = await applyExtensionDetailed(load, action)
  if (outcome.status !== 'applied' && outcome.status !== 'restart-required') {
    throw new Error(outcome.detail ?? outcome.status)
  }
  return outcome.status
}

/** Exact registry update plan for Together itself, delegated to DSH's host plugin manager. */
export interface SelfUpdatePlan {
  readonly packageName: string
  readonly version: string
  readonly installed: string
  readonly registry: string | null
  readonly source: string | undefined
}

/** Host-verified self-update eligibility and target state. */
export type SelfUpdateCheck =
  | { readonly kind: 'ready'; readonly plan: SelfUpdatePlan }
  | { readonly kind: 'restart-pending'; readonly version: string }
  | { readonly kind: 'incompatible'; readonly version: string }
  | { readonly kind: 'current'; readonly installed: string }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'unavailable'; readonly reason?: string }

/** Result of delegating Together's self-update or rollback to DSH's host plugin manager. */
export type SelfUpdateOutcome =
  | { readonly status: 'applied'; readonly version: string }
  | { readonly status: 'restart-required'; readonly version: string }
  | { readonly status: 'cancelled'; readonly restoredFrom?: string; readonly needsManualRecovery?: boolean }
  | {
      readonly status: 'failed'
      readonly failedStep?: 'remove' | 'install' | 'restore' | 'check'
      readonly detail: string
      readonly restoredFrom?: string
      readonly needsManualRecovery?: boolean
      readonly releaseAgeFailure?: ReleaseAgeFailureInfo
    }

/** Request an isolated diagnostic only. No log text, paths or update targets cross this route. */
export async function diagnoseRemovalBlockers(count: number, fetcher: typeof fetch = fetch): Promise<ReleaseAgeExemptEntry[]> {
  if (count < 1 || count > 50) return []
  try {
    const response = await fetcher(PLUGIN_RELEASE_AGE_DIAGNOSE_ROUTE, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', [DESKTOP_RUNTIME_PATH_HEADER]: '1' },
      body: '{}',
    })
    if (!response.ok) return []
    const parsed = releaseAgeDiagnosisSchema.safeParse(await response.json())
    if (!parsed.success) return []
    const { entries } = parsed.data
    if (entries.length !== count || entries.some(entry => entry.name === PLUGIN_PACKAGE_NAME)
      || new Set(entries.map(entry => `${entry.name}@${entry.version}`)).size !== count) return []
    return entries
  } catch {
    // The Host may have been unloaded. Keep the original pnpm error and recovery controls.
    return []
  }
}

export type ExemptReleaseAgeResult =
  | { readonly ok: true; readonly data: ReleaseAgeExemptResponse }
  | { readonly ok: false; readonly error: string; readonly status?: number; readonly code?: string }

/**
 * Ask Together's Host route to add user-confirmed exact `name@version` entries to the
 * active DSH profile's `pnpm-workspace.yaml` (`minimumReleaseAgeExclude`).
 */
export async function exemptReleaseAgeBlockers(
  entries: readonly ReleaseAgeExemptEntry[],
  options?: {
    readonly diagnosed?: boolean
    readonly targetSpec?: ReleaseAgeExemptEntry
    readonly fetcher?: typeof fetch
    readonly ensureHostEnabled?: () => Promise<void>
    readonly sleep?: (ms: number) => Promise<void>
  },
): Promise<ExemptReleaseAgeResult> {
  if (entries.length === 0) {
    return { ok: false, error: 'No package versions specified for exemption.' }
  }
  const fetcher = options?.fetcher ?? fetch
  const sleep = options?.sleep ?? defaultSleep
  let triedReenable = false
  const body = JSON.stringify({
    entries,
    ...(options?.diagnosed ? { diagnosed: true } : options?.targetSpec ? { targetSpec: options.targetSpec } : {}),
  })

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetcher(PLUGIN_RELEASE_AGE_EXEMPT_ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'content-type': 'application/json',
          [DESKTOP_RUNTIME_PATH_HEADER]: '1',
        },
        body,
      })
      let payload: unknown
      try { payload = await response.json() } catch { payload = undefined }
      if (!response.ok) {
        // If DSH's `removeBundle` unloaded Together's Host plugin before pnpm failed (or HMR
        // route registration is still settling), re-enable the bundle and retry briefly.
        if (response.status === 404 && attempt < 2) {
          if (!triedReenable && options?.ensureHostEnabled) {
            triedReenable = true
            try { await options.ensureHostEnabled() } catch { /* best-effort */ }
          }
          await sleep(300 * (attempt + 1))
          continue
        }
        const record = payload && typeof payload === 'object' ? payload as Record<string, unknown> : undefined
        const errText = typeof record?.error === 'string'
          ? record.error
          : `HTTP ${response.status}`
        const code = typeof record?.code === 'string' ? record.code : undefined
        return {
          ok: false,
          error: errText,
          status: response.status,
          ...(code ? { code } : {}),
        }
      }
      const parsed = releaseAgeExemptResponseSchema.safeParse(payload)
      if (!parsed.success) {
        return { ok: false, error: 'Invalid host response while updating pnpm-workspace.yaml.' }
      }
      if (parsed.data.skipped.length > 0) {
        return { ok: false, error: `Unconfirmed package versions: ${parsed.data.skipped.join(', ')}` }
      }
      return { ok: true, data: parsed.data }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
  return { ok: false, error: 'HTTP 404', status: 404 }
}

function isNewerStable(current: string, candidate: string | undefined): candidate is string {
  const normalized = candidate ? normalizePluginVersion(candidate) : undefined
  if (!normalized || isPrereleaseVersion(normalized)) return false
  return pluginUpdateState(current, normalized) === 'available'
}

/** Record the currently running Together version and remember the last distinct version for rollback. */
export function recordRunningVersion(currentVersion: string, storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = safeLocalStorage()): string | undefined {
  const current = normalizePluginVersion(currentVersion)
  if (!current || !storage) return undefined
  try {
    const raw = storage.getItem(VERSION_HISTORY_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) as { current?: string; previous?: string } : undefined
    const prevCurrent = parsed?.current ? normalizePluginVersion(parsed.current) : undefined
    const storedPrevious = parsed?.previous ? normalizePluginVersion(parsed.previous) : undefined
    if (prevCurrent && prevCurrent !== current) {
      storage.setItem(VERSION_HISTORY_STORAGE_KEY, JSON.stringify({
        current,
        previous: prevCurrent,
        updatedAt: Date.now(),
      }))
      return prevCurrent
    }
    if (!prevCurrent) {
      storage.setItem(VERSION_HISTORY_STORAGE_KEY, JSON.stringify({
        current,
        ...(storedPrevious && storedPrevious !== current ? { previous: storedPrevious } : {}),
        updatedAt: Date.now(),
      }))
    }
    return storedPrevious && storedPrevious !== current ? storedPrevious : undefined
  } catch {
    return undefined
  }
}

/** Explicitly persist the version we are migrating away from right before applying a version change. */
export function rememberPreviousVersion(fromVersion: string, toVersion: string, storage: Pick<Storage, 'setItem'> | undefined = safeLocalStorage()): void {
  const from = normalizePluginVersion(fromVersion)
  const to = normalizePluginVersion(toVersion)
  if (!from || !to || from === to || !storage) return
  try {
    storage.setItem(VERSION_HISTORY_STORAGE_KEY, JSON.stringify({
      current: to,
      previous: from,
      updatedAt: Date.now(),
    }))
  } catch {
    // Ignore private-mode / quota storage failures.
  }
}

/** Read the previously installed version if one was recorded. */
export function readPreviousVersion(currentVersion: string, storage: Pick<Storage, 'getItem'> | undefined = safeLocalStorage()): string | undefined {
  const current = normalizePluginVersion(currentVersion)
  if (!current || !storage) return undefined
  try {
    const raw = storage.getItem(VERSION_HISTORY_STORAGE_KEY)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as { current?: string; previous?: string }
    const prev = parsed.previous ? normalizePluginVersion(parsed.previous) : undefined
    if (prev && prev !== current) return prev
    const prevCurrent = parsed.current ? normalizePluginVersion(parsed.current) : undefined
    if (prevCurrent && prevCurrent !== current) return prevCurrent
    return undefined
  } catch {
    return undefined
  }
}

function safeLocalStorage(): Storage | undefined {
  try { return typeof window !== 'undefined' ? window.localStorage : undefined }
  catch { return undefined }
}

/** Read whether the user explicitly opted into fetching Beta / prerelease updates. Defaults to `false`. */
export function readBetaChannelEnabled(
  storage: Pick<Storage, 'getItem'> | undefined = safeLocalStorage(),
): boolean {
  if (!storage) return false
  try {
    return storage.getItem(BETA_CHANNEL_STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

/** Persist the user's explicit opt-in preference for fetching Beta / prerelease updates. */
export function writeBetaChannelEnabled(
  enabled: boolean,
  storage: Pick<Storage, 'setItem'> | undefined = safeLocalStorage(),
): void {
  if (!storage) return
  try {
    storage.setItem(BETA_CHANNEL_STORAGE_KEY, enabled ? 'true' : 'false')
  } catch {
    // Ignore private-mode / quota storage failures.
  }
}

/** Pick the fastest registry that already has `targetVersion` available. */
export function pickSmartRegistry(
  targetVersion: string,
  options: {
    readonly mirrorSynced?: Readonly<Record<string, boolean>>
    readonly preferredRegistry?: string | null
  },
): string | null {
  if (options.mirrorSynced?.[targetVersion] === true) {
    return NPM_MIRROR_REGISTRY
  }
  if (options.preferredRegistry !== undefined) {
    return options.preferredRegistry
  }
  return OFFICIAL_NPM_REGISTRY
}

export type VersionChannelKind = 'previous' | 'stable' | 'beta'

export interface SelectableVersionOption {
  readonly channel: VersionChannelKind
  readonly version: string
  readonly prerelease: boolean
  readonly relation: 'upgrade' | 'downgrade' | 'current'
  readonly incompatible: boolean
  readonly publishedAt?: string
  readonly url?: string
  readonly registry: string | null
  readonly mirrorSynced?: boolean
  readonly fromHistory?: boolean
}

export interface SelfUpdateDialogData {
  readonly currentVersion: string
  readonly installedVersion: string
  readonly restartPendingVersion?: string
  readonly canSelfUpdate: boolean
  readonly canDowngrade: boolean
  readonly unsupportedReason?: 'non-registry' | 'unavailable'
  readonly bundleSource?: string
  readonly defaultRegistry: string | null
  readonly includeBeta: boolean
  readonly catalog: PluginReleaseCatalog
  readonly options: readonly SelectableVersionOption[]
  readonly defaultSelection?: VersionChannelKind
  readonly hostManager?: Manager
  /** Registry-managed curated companion extensions currently installed in this DSH profile. */
  readonly installedRegistryExtensions?: readonly InstalledRegistryExtensionInfo[]
}

/**
 * Inspect whether Together itself can be updated through DSH's host plugin manager.
 * Queries official npm first to bypass mirror lag and `installedFrom` stickiness,
 * falling back to the user's configured registry plan if direct npmjs.org is refused.
 * @param load - On-demand loader for `remote.pluginManager` and profile bundles.
 * @param currentVersion - The running bundle's built version.
 * @returns Host-checked update readiness, compatibility, or non-registry reason.
 */
export async function checkSelfUpdate(
  load: NonNullable<ExtensionActions['loadExtensions']>,
  currentVersion: string,
): Promise<SelfUpdateCheck> {
  let loaded: Awaited<ReturnType<NonNullable<ExtensionActions['loadExtensions']>>>
  try { loaded = await load() }
  catch (error) { return { kind: 'unavailable', reason: error instanceof Error ? error.message : String(error) } }
  const { manager, bundles } = loaded
  const bundle = bundles.find(item => item.name === PLUGIN_PACKAGE_NAME)
  if (!bundle) return { kind: 'unsupported' }
  if (isNewerStable(currentVersion, bundle.version)) return { kind: 'restart-pending', version: bundle.version }
  if (bundle.update !== 'registry' || bundle.readOnlyReason || !manager.listVersions || !manager.updateBundle) {
    return { kind: 'unsupported' }
  }
  let list: VersionList
  try {
    const primary = await unwrap(manager.listVersions(bundle.name, { registry: npmRegistry })).catch(() => undefined)
    list = primary?.status === 'listed' ? primary : await unwrap(manager.listVersions(bundle.name, {}))
  } catch (error) {
    return { kind: 'unavailable', reason: error instanceof Error ? error.message : String(error) }
  }
  if (list.status === 'refused') return { kind: 'unavailable', reason: list.reason }
  if (isNewerStable(currentVersion, list.installed)) return { kind: 'restart-pending', version: list.installed }
  const next = list.versions.find(v => v.bundle && !v.prerelease && !v.incompatible && v.deprecated === undefined)
  if (next) {
    return {
      kind: 'ready',
      plan: {
        packageName: bundle.name,
        version: next.version,
        installed: list.installed,
        registry: list.registry,
        source: bundle.source,
      },
    }
  }
  const incompatible = list.versions.find(v => v.bundle && !v.prerelease && v.incompatible !== undefined && v.deprecated === undefined)
  if (incompatible) return { kind: 'incompatible', version: incompatible.version }
  return { kind: 'current', installed: list.installed }
}

/**
 * Load all data needed for the interactive multi-version self-update modal:
 * - Host bundle eligibility + compatibility versions (`listVersions`)
 * - Multi-version release & changelog catalog (`PLUGIN_RELEASES_ROUTE`, with graceful fallback)
 * - Smart selection of up to 3 channels: previous (rollback), latest stable (default), and latest beta.
 */
export async function loadSelfUpdateDialogData(params: {
  readonly currentVersion: string
  readonly includeBeta?: boolean
  readonly loadExtensions?: ExtensionActions['loadExtensions']
  readonly fetcher?: typeof fetch
  readonly signal?: AbortSignal
  readonly storage?: Pick<Storage, 'getItem' | 'setItem'>
}): Promise<SelfUpdateDialogData> {
  const currentVersion = normalizePluginVersion(params.currentVersion) ?? params.currentVersion
  const includeBeta = params.includeBeta === true
  const fetcher = params.fetcher ?? fetch
  const recordedPrevious = readPreviousVersion(currentVersion, params.storage)
  const releasesUrl = includeBeta ? `${PLUGIN_RELEASES_ROUTE}?includeBeta=1` : PLUGIN_RELEASES_ROUTE

  const [catalogResult, hostResult] = await Promise.allSettled([
    (async () => {
      const response = await fetcher(releasesUrl, {
        ...(params.signal ? { signal: params.signal } : {}),
        cache: 'no-store',
        credentials: 'same-origin',
      })
      if (!response.ok) throw new Error(`Release catalog HTTP ${response.status}`)
      return pluginReleaseCatalogSchema.parse(await response.json())
    })(),
    params.loadExtensions ? params.loadExtensions() : Promise.resolve(undefined),
  ])

  const catalog: PluginReleaseCatalog = catalogResult.status === 'fulfilled'
    ? catalogResult.value
    : { releases: [] }

  const hostLoaded = hostResult.status === 'fulfilled' ? hostResult.value : undefined
  const hostManager = hostLoaded?.manager
  const selfBundle = hostLoaded?.bundles.find(item => item.name === PLUGIN_PACKAGE_NAME)
  const installedVersion = normalizePluginVersion(selfBundle?.version ?? '') ?? currentVersion
  const restartPendingVersion = comparePluginVersions(installedVersion, currentVersion) !== 0 ? installedVersion : undefined

  const isRegistryBundle = Boolean(
    selfBundle
    && selfBundle.update === 'registry'
    && !selfBundle.readOnlyReason
    && hostManager?.updateBundle,
  )
  const canDowngrade = Boolean(isRegistryBundle && hostManager?.removeBundle && hostManager?.installBundle)

  let hostVersionList: Extract<VersionList, { status: 'listed' }> | undefined
  if (isRegistryBundle && hostManager?.listVersions) {
    try {
      const mirrorFirst = await unwrap(hostManager.listVersions(selfBundle!.name, {})).catch(() => undefined)
      const official = await unwrap(hostManager.listVersions(selfBundle!.name, { registry: OFFICIAL_NPM_REGISTRY })).catch(() => undefined)
      if (official?.status === 'listed') hostVersionList = official
      else if (mirrorFirst?.status === 'listed') hostVersionList = mirrorFirst
    } catch {
      // Fall back to catalog-only version info
    }
  }

  if (catalogResult.status === 'rejected' && !hostVersionList) {
    throw catalogResult.reason instanceof Error
      ? catalogResult.reason
      : new Error(String(catalogResult.reason))
  }

  const hostVersionMap = new Map<string, HostVersionEntry>()
  for (const item of hostVersionList?.versions ?? []) {
    const ver = normalizePluginVersion(item.version)
    if (ver) hostVersionMap.set(ver, item)
  }

  const releaseMap = new Map<string, PluginReleaseEntry>()
  for (const entry of catalog.releases) {
    releaseMap.set(entry.version, entry)
  }

  const defaultRegistry = hostVersionList?.registry ?? OFFICIAL_NPM_REGISTRY
  const mirrorSynced = catalog.mirrorSynced

  // Resolve latest stable version from host + catalog.
  const hostLatestStable = hostVersionList?.versions.find(v => v.bundle && !v.prerelease && !v.incompatible && v.deprecated === undefined)?.version
  const catalogLatestStable = catalog.latestStable
    ?? catalog.releases.find(entry => !entry.prerelease)?.version
  const latestStable = pickHighestVersion(hostLatestStable, catalogLatestStable, isPrereleaseVersion(currentVersion) ? undefined : currentVersion)

  // Resolve latest beta/prerelease version only when the user explicitly opted into beta updates.
  const hostLatestBeta = includeBeta
    ? hostVersionList?.versions.find(v => v.bundle && v.prerelease && !v.incompatible && v.deprecated === undefined)?.version
    : undefined
  const catalogLatestBeta = includeBeta
    ? (catalog.latestBeta ?? catalog.releases.find(entry => entry.prerelease)?.version)
    : undefined
  const latestBeta = includeBeta
    ? pickHighestVersion(hostLatestBeta, catalogLatestBeta, isPrereleaseVersion(currentVersion) ? currentVersion : undefined)
    : undefined

  // Resolve previous/rollback version: recorded history first, else highest stable strictly older than currentVersion.
  const fallbackPrevious = catalog.releases.find(entry =>
    !entry.prerelease && comparePluginVersions(entry.version, currentVersion) < 0,
  )?.version
  const previousVersion = (recordedPrevious && recordedPrevious !== currentVersion && (releaseMap.has(recordedPrevious) || comparePluginVersions(recordedPrevious, currentVersion) < 0))
    ? recordedPrevious
    : fallbackPrevious

  const makeOption = (channel: VersionChannelKind, version: string, fromHistory?: boolean): SelectableVersionOption => {
    const release = releaseMap.get(version)
    const hostInfo = hostVersionMap.get(version)
    const cmp = comparePluginVersions(version, currentVersion)
    const relation: SelectableVersionOption['relation'] = cmp > 0 ? 'upgrade' : cmp < 0 ? 'downgrade' : 'current'
    const registry = pickSmartRegistry(version, {
      ...(mirrorSynced ? { mirrorSynced } : {}),
      preferredRegistry: defaultRegistry,
    })
    const publishedAt = release?.publishedAt ?? hostInfo?.publishedAt
    return {
      channel,
      version,
      prerelease: release?.prerelease ?? hostInfo?.prerelease ?? isPrereleaseVersion(version),
      relation,
      incompatible: hostInfo?.incompatible !== undefined,
      ...(publishedAt ? { publishedAt } : {}),
      ...(release?.url ? { url: release.url } : {}),
      registry,
      ...(mirrorSynced && version in mirrorSynced ? { mirrorSynced: mirrorSynced[version] } : {}),
      ...(fromHistory ? { fromHistory: true } : {}),
    }
  }

  const options: SelectableVersionOption[] = []
  if (previousVersion) options.push(makeOption('previous', previousVersion, previousVersion === recordedPrevious))
  if (latestStable) options.push(makeOption('stable', latestStable))
  if (includeBeta && latestBeta) options.push(makeOption('beta', latestBeta))

  const defaultSelection: VersionChannelKind | undefined =
    options.some(o => o.channel === 'stable') ? 'stable' : options[0]?.channel

  const unsupportedReason = isRegistryBundle
    ? undefined
    : hostLoaded === undefined
      ? 'unavailable'
      : 'non-registry'

  const installedRegistryExtensions = hostLoaded
    ? findInstalledRegistryExtensions(hostLoaded.bundles)
    : undefined

  return {
    currentVersion,
    installedVersion,
    ...(restartPendingVersion ? { restartPendingVersion } : {}),
    canSelfUpdate: isRegistryBundle,
    canDowngrade,
    ...(unsupportedReason ? { unsupportedReason } : {}),
    ...(selfBundle?.source ? { bundleSource: selfBundle.source } : {}),
    defaultRegistry,
    includeBeta,
    catalog,
    options,
    ...(defaultSelection ? { defaultSelection } : {}),
    ...(hostManager ? { hostManager } : {}),
    ...(installedRegistryExtensions && installedRegistryExtensions.length > 0
      ? { installedRegistryExtensions }
      : {}),
  }
}

function pickHighestVersion(...candidates: readonly (string | undefined)[]): string | undefined {
  let best: string | undefined
  for (const raw of candidates) {
    const normalized = raw ? normalizePluginVersion(raw) : undefined
    if (!normalized) continue
    if (!best || comparePluginVersions(normalized, best) > 0) best = normalized
  }
  return best
}

const TRANSIENT_FS_LOCK_RE = /\b(?:EPERM|EBUSY|EACCES|ENOTEMPTY)\b|operation not permitted|resource busy or locked|being used by another process/i

function changeDetail(change: Change): string {
  return change.error?.diagnostic ?? change.error?.code ?? change.application
}

function isTransientFsLockError(detail: string | undefined): boolean {
  return Boolean(detail && TRANSIENT_FS_LOCK_RE.test(detail))
}

function isReleaseAgeError(detail: string | undefined): boolean {
  return Boolean(detail && parseReleaseAgeFailure(detail))
}

function isAlreadyInstalledChange(change: Change): boolean {
  return change.error?.code === 'already-installed'
    || /already[- ]installed/i.test(change.error?.diagnostic ?? '')
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

/**
 * Remove a bundle with short backoff retries for transient Windows filesystem locks
 * (e.g., `EPERM: rename package.json.<tmp> -> package.json` caused by antivirus or
 * file watchers holding `package.json` right after `selectBundle(name, false)`).
 */
async function removeBundleWithRetry(
  manager: Manager,
  packageName: string,
  sleep: (ms: number) => Promise<void>,
  logs?: readonly string[],
): Promise<Change> {
  if (!manager.removeBundle) throw new Error('downgrade-unavailable')
  let last: Change = { application: 'failed', error: { code: 'operation-error', diagnostic: 'removeBundle unavailable' } }
  let anyChanged = false
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      last = await unwrap(manager.removeBundle(packageName))
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      last = { application: 'failed', changed: anyChanged, error: { code: 'operation-error', diagnostic: detail } }
    }
    if (last.changed) anyChanged = true
    if (last.application === 'applied' || last.application === 'restart-required') {
      return anyChanged ? { ...last, changed: true } : last
    }
    // A retry after a half-completed removal may observe the package already removed from `dependencies`.
    if (attempt > 1 && last.error?.code === 'not-removable') {
      return { application: 'applied', changed: true }
    }
    if (last.application === 'cancelled') {
      return anyChanged ? { ...last, changed: true } : last
    }
    const detail = changeDetail(last)
    if (isReleaseAgeError(detail) || isReleaseAgeError(logs?.join('\n'))) {
      break
    }
    if (attempt < 3 && (isTransientFsLockError(detail) || (attempt === 1 && anyChanged))) {
      await sleep(1000 * attempt)
      continue
    }
    break
  }
  return anyChanged ? { ...last, changed: true } : last
}

/**
 * Install a bundle with resilience against transient Windows FS locks and stale
 * half-removed `dependencies` entries (`already-installed`).
 */
async function installBundleWithRetry(
  manager: Manager,
  spec: string,
  options: {
    readonly registry?: string | null
    readonly saveExact?: boolean
    readonly enabled: boolean
    readonly requestId: string
  },
  packageName: string,
  sleep: (ms: number) => Promise<void>,
): Promise<Change> {
  if (!manager.installBundle) throw new Error('management-unavailable')
  let last: Change = { application: 'failed', error: { code: 'operation-error', diagnostic: 'installBundle unavailable' } }
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      last = await unwrap(manager.installBundle(spec, options))
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      last = { application: 'failed', error: { code: 'operation-error', diagnostic: detail } }
    }
    if (last.application === 'applied' || last.application === 'restart-required' || last.application === 'cancelled') {
      return last
    }
    const detail = changeDetail(last)
    if (isReleaseAgeError(detail)) {
      break
    }
    if (attempt === 1 && isAlreadyInstalledChange(last) && manager.removeBundle) {
      await sleep(600)
      const cleaned = await removeBundleWithRetry(manager, packageName, sleep)
      if (cleaned.application === 'applied' || cleaned.application === 'restart-required') {
        continue
      }
      return isReleaseAgeError(changeDetail(cleaned)) ? cleaned : last
    }
    if (attempt === 1 && isTransientFsLockError(detail)) {
      await sleep(1200)
      continue
    }
    break
  }
  return last
}

/**
 * Verify that `packageName@expectedVersion` is still installed without errors.
 * DSH's `removeBundle` disables and unloads the bundle (`selectBundle(name, false)` + `reload()`)
 * BEFORE running `pnpm remove`. If `pnpm remove` then fails (e.g. `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`),
 * the bundle remains installed on disk with `enabled: false` and its Host HTTP routes are unloaded.
 * Re-enabling it via `setBundleEnabled(name, true)` does not run pnpm and immediately remounts Host routes.
 */
async function ensureBundleIntactAndEnabled(
  manager: Manager,
  packageName: string,
  expectedVersion: string,
): Promise<boolean> {
  try {
    const bundles = await callListBundles(manager)
    const found = bundles.find(item => item.name === packageName)
    if (!found || found.error || found.version !== expectedVersion) {
      return false
    }
    if (found.enabled) {
      return true
    }
    if (!manager.setBundleEnabled) {
      return false
    }
    const reenabled = await unwrap(manager.setBundleEnabled(packageName, true))
    return reenabled.application === 'applied' || reenabled.application === 'restart-required'
  } catch {
    return false
  }
}

async function switchViaRemoveAndInstall(
  manager: Manager,
  plan: SelfUpdatePlan,
  options: {
    readonly requestId: string
    readonly registry: string | null
    readonly onStep?: (step: PluginUpdateStep) => void
    readonly sleep: (ms: number) => Promise<void>
    readonly alreadyRemovedChanged?: boolean
    readonly logs?: readonly string[]
  },
): Promise<SelfUpdateOutcome> {
  if (!manager.removeBundle || !manager.installBundle) {
    throw new Error('downgrade-unavailable')
  }
  options.onStep?.('removing')
  const removed = await removeBundleWithRetry(manager, plan.packageName, options.sleep, options.logs)
  const removeMutated = Boolean(removed.changed || options.alreadyRemovedChanged)
  if (removed.application === 'failed' || removed.application === 'cancelled') {
    const detail = changeDetail(removed)
    const releaseAgeFailure = parseReleaseAgeFailure([detail, ...(options.logs ?? [])].join('\n'))
    const intact = (!removeMutated || releaseAgeFailure !== undefined)
      && await ensureBundleIntactAndEnabled(manager, plan.packageName, plan.installed)
    if (intact) {
      return removed.application === 'cancelled'
        ? { status: 'cancelled', restoredFrom: plan.installed }
        : {
            status: 'failed',
            failedStep: 'remove',
            detail,
            restoredFrom: plan.installed,
            ...(releaseAgeFailure ? { releaseAgeFailure } : {}),
          }
    }
    if (releaseAgeFailure) {
      return {
        status: 'failed',
        failedStep: 'remove',
        detail,
        needsManualRecovery: true,
        releaseAgeFailure,
      }
    }
    // `removeBundle` partially mutated disk state (e.g. disabled bundle + deleted node_modules
    // before failing on Windows `EPERM` package.json rename): actively heal before returning.
    options.onStep?.('restoring')
    const recovered = await recoverSelfBundle(manager, plan.installed, {
      registry: options.registry ?? NPM_MIRROR_REGISTRY,
      sleep: options.sleep,
    }).catch((): SelfUpdateOutcome => ({ status: 'failed', detail: 'restore-failed', needsManualRecovery: true }))
    const restored = recovered.status === 'applied' || recovered.status === 'restart-required'
    if (removed.application === 'cancelled') {
      return {
        status: 'cancelled',
        ...(restored ? { restoredFrom: plan.installed } : { needsManualRecovery: true }),
      }
    }
    return {
      status: 'failed',
      failedStep: 'remove',
      detail,
      ...(restored ? { restoredFrom: plan.installed } : { needsManualRecovery: true }),
    }
  }

  options.onStep?.('installing')
  const installed = await installBundleWithRetry(
    manager,
    `${plan.packageName}@${plan.version}`,
    {
      registry: options.registry,
      saveExact: true,
      enabled: true,
      requestId: options.requestId,
    },
    plan.packageName,
    options.sleep,
  )
  if (installed.application === 'applied' || installed.application === 'restart-required') {
    return { status: installed.application, version: plan.version }
  }

  // Install failed or cancelled after removal -> automatically restore previous version.
  options.onStep?.('restoring')
  let restored = false
  try {
    const restoreOutcome = await recoverSelfBundle(manager, plan.installed, {
      registry: options.registry ?? NPM_MIRROR_REGISTRY,
      sleep: options.sleep,
    })
    restored = restoreOutcome.status === 'applied' || restoreOutcome.status === 'restart-required'
  } catch {
    restored = false
  }

  if (installed.application === 'cancelled') {
    return {
      status: 'cancelled',
      ...(restored ? { restoredFrom: plan.installed } : { needsManualRecovery: true }),
    }
  }
  const detail = changeDetail(installed)
  const releaseAgeFailure = parseReleaseAgeFailure(detail)
  return {
    status: 'failed',
    failedStep: 'install',
    detail,
    ...(restored ? { restoredFrom: plan.installed } : { needsManualRecovery: true }),
    ...(releaseAgeFailure ? { releaseAgeFailure } : {}),
  }
}

/**
 * Reverify the installed bundle and delegate Together's update to DSH's host plugin manager.
 * Passing an exact version bypasses pnpm's default non-strict minimumReleaseAge downgrade while
 * preserving DSH's file locking, compatibility checks, and automatic rollback on failure.
 * @param load - On-demand loader for `remote.pluginManager` and profile bundles.
 * @param plan - Verified update target produced by {@link checkSelfUpdate}.
 * @returns Applied/restart status or failure details including automatic rollback info.
 */
export async function applySelfUpdate(
  load: ExtensionActions['loadExtensions'],
  plan: SelfUpdatePlan,
  options?: {
    readonly requestId?: string
    readonly registryOverride?: string | null
    readonly logs?: readonly string[]
    readonly onStep?: (step: PluginUpdateStep) => void
    readonly sleep?: (ms: number) => Promise<void>
  },
): Promise<SelfUpdateOutcome> {
  if (!load) throw new Error('management-unavailable')
  const { manager, bundles } = await load()
  const current = bundles.find(item => item.name === plan.packageName)
  if (
    plan.packageName !== PLUGIN_PACKAGE_NAME
    || current?.update !== 'registry'
    || current.readOnlyReason
    || current.version !== plan.installed
    || current.source !== plan.source
  ) {
    throw new Error('profile-changed')
  }

  const requestId = options?.requestId ?? crypto.randomUUID()
  const registry = options?.registryOverride !== undefined ? options.registryOverride : plan.registry
  const sleep = options?.sleep ?? defaultSleep
  const direction = comparePluginVersions(plan.version, plan.installed)

  if (direction === 0) {
    return { status: 'applied', version: plan.version }
  }

  // Remember the version we're switching away from so the user can roll back later.
  rememberPreviousVersion(plan.installed, plan.version)

  // Upgrade (including upgrading to a newer beta): delegate to DSH's native `updateBundle`.
  if (direction > 0) {
    if (!manager.updateBundle) throw new Error('management-unavailable')
    const outcome = await unwrap(manager.updateBundle(plan.packageName, plan.version, {
      registry,
      requestId,
    }))
    if (outcome.result.application === 'applied' || outcome.result.application === 'restart-required') {
      return { status: outcome.result.application, version: plan.version }
    }
    const detail = changeDetail(outcome.result)
    const releaseAgeFailure = parseReleaseAgeFailure([detail, ...(options?.logs ?? [])].join('\n'))
    // On Windows, `updateBundle`'s internal `removeBundle` can fail mid-way with EPERM
    // after disabling the bundle and deleting `node_modules`. Retry the removal and continue,
    // but never treat pnpm supply-chain release-age policy violations as transient FS locks.
    if (
      outcome.result.application === 'failed'
      && outcome.step === 'remove'
      && !releaseAgeFailure
      && (outcome.result.changed || isTransientFsLockError(detail))
      && manager.removeBundle
      && manager.installBundle
    ) {
      await sleep(1000)
      return switchViaRemoveAndInstall(manager, plan, {
        requestId,
        registry,
        ...(options?.onStep ? { onStep: options.onStep } : {}),
        sleep,
        alreadyRemovedChanged: Boolean(outcome.result.changed),
        ...(options?.logs ? { logs: options.logs } : {}),
      })
    }

    const restored = outcome.restore?.application === 'applied' || outcome.restore?.application === 'restart-required'
    // A policy failure during either lockfile verification or resolution can leave Together disabled.
    const intactAfterReleaseAge = !restored
      && outcome.result.application === 'failed'
      && outcome.step === 'remove'
      && releaseAgeFailure !== undefined
      && await ensureBundleIntactAndEnabled(manager, plan.packageName, plan.installed)
    const needsRecovery = !restored && !intactAfterReleaseAge && (outcome.step === 'install' || outcome.step === 'restore' || (outcome.step === 'remove' && Boolean(outcome.result.changed || releaseAgeFailure)))
    if (outcome.result.application === 'cancelled') {
      return {
        status: 'cancelled',
        ...(restored ? { restoredFrom: outcome.from || plan.installed } : { needsManualRecovery: needsRecovery }),
      }
    }
    return {
      status: 'failed',
      ...(outcome.step === 'remove' || outcome.step === 'install' || outcome.step === 'restore' || outcome.step === 'check' ? { failedStep: outcome.step } : {}),
      detail,
      ...(restored || intactAfterReleaseAge
        ? { restoredFrom: outcome.from || plan.installed }
        : { needsManualRecovery: needsRecovery }),
      ...(releaseAgeFailure ? { releaseAgeFailure } : {}),
    }
  }

  // Downgrade / rollback (DSH `updateBundle` refuses `!semver.gt(target, from)`):
  // run `removeBundle` (with Windows lock retries) + `installBundle(pkg@target)` with automatic restore on failure.
  return switchViaRemoveAndInstall(manager, plan, {
    requestId,
    registry,
    ...(options?.logs ? { logs: options.logs } : {}),
    ...(options?.onStep ? { onStep: options.onStep } : {}),
    sleep,
  })
}

/**
 * Emergency recovery when both the target install and automatic restore failed, leaving Together uninstalled
 * or half-removed (e.g. `dependencies` still present while `node_modules` was deleted on Windows EPERM).
 * Uses the surviving root-context `pluginManager` handles without `expected` guard so the user can
 * always bring back a working version directly from the surviving floating modal.
 */
export async function recoverSelfBundle(
  manager: Manager,
  version: string,
  options?: {
    readonly registry?: string | null
    readonly requestId?: string
    readonly sleep?: (ms: number) => Promise<void>
  },
): Promise<SelfUpdateOutcome> {
  if (!manager.installBundle) throw new Error('management-unavailable')
  const normalized = normalizePluginVersion(version)
  if (!normalized) throw new Error(`Invalid recovery version: ${version}`)
  const requestId = options?.requestId ?? crypto.randomUUID()
  const registry = options?.registry !== undefined ? options.registry : NPM_MIRROR_REGISTRY
  const sleep = options?.sleep ?? defaultSleep

  // If a prior `removeBundle` failed mid-way (leaving `dependencies` intact while `node_modules`
  // was deleted), clean up the stale dependency entry first so `installBundle` won't fail with `already-installed`.
  if (manager.removeBundle) {
    try {
      const bundles = await callListBundles(manager)
      const existing = bundles.find(item => item.name === PLUGIN_PACKAGE_NAME)
      if (existing && (!existing.enabled || existing.error || existing.version !== normalized)) {
        const cleanup = await removeBundleWithRetry(manager, PLUGIN_PACKAGE_NAME, sleep)
        if (cleanup.application === 'cancelled') return { status: 'cancelled', needsManualRecovery: true }
        if (cleanup.application === 'failed') {
          const detail = changeDetail(cleanup)
          const releaseAgeFailure = parseReleaseAgeFailure(detail)
          if (releaseAgeFailure) return { status: 'failed', failedStep: 'restore', detail, needsManualRecovery: true, releaseAgeFailure }
        }
      }
    } catch {
      // Fall through to `installBundleWithRetry`, which also handles `already-installed` reactively.
    }
  }

  const change = await installBundleWithRetry(
    manager,
    `${PLUGIN_PACKAGE_NAME}@${normalized}`,
    {
      registry,
      saveExact: true,
      enabled: true,
      requestId,
    },
    PLUGIN_PACKAGE_NAME,
    sleep,
  )
  if (change.application === 'applied' || change.application === 'restart-required') {
    return { status: change.application, version: normalized }
  }
  if (change.application === 'cancelled') {
    return { status: 'cancelled', needsManualRecovery: true }
  }
  const detail = changeDetail(change)
  const releaseAgeFailure = parseReleaseAgeFailure(detail)
  return {
    status: 'failed',
    failedStep: 'restore',
    detail,
    needsManualRecovery: true,
    ...(releaseAgeFailure ? { releaseAgeFailure } : {}),
  }
}
