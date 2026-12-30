/**
 * Host-side suite update checker for `dsh-harness-together` and its installed
 * companion extensions.
 *
 * Uses full npm packuments (`Accept: application/json`) paired with persistent
 * ETag conditional requests (`If-None-Match` -> HTTP 304 Not Modified) so
 * unchanged checks transfer zero body bytes while still retaining exact
 * `time[version]` publish timestamps needed to enforce the 24-hour release-age
 * cooldown on automatic update reminders.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  CURATED_EXTENSIONS,
  EXTENSION_COMPAT_MANIFEST,
  isExtensionVersionWithinUpperBound,
  type CuratedExtension,
} from './extension-compat.ts'
import {
  AUTO_UPDATE_MIN_RELEASE_AGE_MS,
  PLUGIN_PACKAGE_NAME,
  comparePluginVersions,
  isPrereleaseVersion,
  normalizePluginVersion,
  suiteUpdateCheckResponseSchema,
  type SuiteUpdateCheckItem,
  type SuiteUpdateCheckRequest,
  type SuiteUpdateCheckResponse,
  type SuiteUpdateTarget,
} from './plugin-update-contract.ts'
import { publicDownload } from './public-download.ts'

const NPMMIRROR_REGISTRY = 'https://registry.npmmirror.com/'
const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org/'
/** Short in-process/disk freshness window to dedupe rapid repeated auto-checks (5 min). */
const AUTO_CACHE_DEDUPE_MS = 5 * 60 * 1000
const MAX_CONCURRENCY = 3
const CACHE_SCHEMA_VERSION = 1

/** Slim version record persisted in the local ETag metadata cache. */
export interface CachedVersionRecord {
  readonly version: string
  readonly prerelease: boolean
  readonly publishedAt?: string
  readonly deprecated?: boolean
  readonly hasBundle: boolean
}

interface CachedPackageEntry {
  readonly packageName: string
  readonly registry: string
  readonly etag?: string
  readonly fetchedAt: number
  readonly versions: readonly CachedVersionRecord[]
}

interface DiskCacheDocument {
  readonly schemaVersion: number
  readonly packages: Record<string, CachedPackageEntry>
}

const ALLOWED_PACKAGES: ReadonlyMap<string, string> = new Map<string, string>([
  ['together', PLUGIN_PACKAGE_NAME],
  ...CURATED_EXTENSIONS.map(name => [name, EXTENSION_COMPAT_MANIFEST[name].packageName] as const),
])

function isCuratedExtensionId(id: string): id is CuratedExtension {
  return (CURATED_EXTENSIONS as readonly string[]).includes(id)
}

function encodePackageName(packageName: string): string {
  return packageName.startsWith('@')
    ? `@${encodeURIComponent(packageName.slice(1))}`
    : encodeURIComponent(packageName)
}

function parseTimestampMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : undefined
}

/** Extract slim, DSH-relevant version metadata from a raw npm packument JSON object. */
export function extractPackumentVersions(raw: unknown): CachedVersionRecord[] {
  if (!raw || typeof raw !== 'object') return []
  const doc = raw as {
    readonly versions?: Record<string, unknown>
    readonly time?: Record<string, unknown>
  }
  if (!doc.versions || typeof doc.versions !== 'object') return []
  const timeMap = doc.time && typeof doc.time === 'object' ? doc.time : {}
  const out: CachedVersionRecord[] = []
  for (const [rawVer, meta] of Object.entries(doc.versions)) {
    const version = normalizePluginVersion(rawVer)
    if (!version) continue
    const obj = meta && typeof meta === 'object' ? meta as Record<string, unknown> : {}
    const dshMeta = obj.dsh
    const hasBundle = Boolean(
      dshMeta && typeof dshMeta === 'object' && 'bundle' in dshMeta && Boolean((dshMeta as { bundle?: unknown }).bundle),
    )
    const deprecated = typeof obj.deprecated === 'string' && obj.deprecated.trim().length > 0
    const rawTime = timeMap[rawVer] ?? timeMap[version]
    const publishedAt = typeof rawTime === 'string' && parseTimestampMs(rawTime) !== undefined ? rawTime : undefined
    out.push({
      version,
      prerelease: isPrereleaseVersion(version),
      ...(publishedAt ? { publishedAt } : {}),
      ...(deprecated ? { deprecated: true } : {}),
      hasBundle,
    })
  }
  out.sort((a, b) => comparePluginVersions(b.version, a.version))
  return out
}

/** Merge two registry version lists, keeping the newest union and preferring known publish timestamps. */
function mergeVersionRecords(
  primary: readonly CachedVersionRecord[],
  secondary: readonly CachedVersionRecord[],
): CachedVersionRecord[] {
  const byVersion = new Map<string, CachedVersionRecord>()
  for (const item of [...secondary, ...primary]) {
    const existing = byVersion.get(item.version)
    if (!existing) {
      byVersion.set(item.version, item)
      continue
    }
    byVersion.set(item.version, {
      version: item.version,
      prerelease: item.prerelease,
      hasBundle: existing.hasBundle || item.hasBundle,
      ...(existing.deprecated || item.deprecated ? { deprecated: true } : {}),
      ...(item.publishedAt ?? existing.publishedAt ? { publishedAt: item.publishedAt ?? existing.publishedAt } : {}),
    })
  }
  return [...byVersion.values()].sort((a, b) => comparePluginVersions(b.version, a.version))
}

export interface SuiteCandidateSelection {
  readonly targetVersion?: string
  readonly targetPublishedAt?: string
  readonly targetPrerelease?: boolean
  readonly withinReleaseAgeCooldown?: boolean
  readonly heldBackVersion?: string
  readonly heldBackPublishedAt?: string
  readonly blockedByTogetherVersion?: string
}

/**
 * Pure candidate selector implementing Strategy A:
 * - Filters to bundle releases strictly newer than `installedVersion`, not deprecated,
 *   matching channel policy (prereleases allowed only for `together` when `includeBeta` is true),
 *   and respecting `EXTENSION_COMPAT_MANIFEST` upper bounds for tightly coupled extensions.
 * - In `auto` mode (`minReleaseAgeMs > 0`): selects the highest eligible version whose
 *   `publishedAt` is at least `minReleaseAgeMs` (24h) old, and records any newer `<24h`
 *   release under `heldBackVersion` so the UI knows a fresh release is waiting in cooldown.
 * - In `manual` mode (`minReleaseAgeMs === 0`): selects the newest eligible version immediately
 *   and marks `withinReleaseAgeCooldown: true` when it is younger than 24 hours.
 */
export function selectSuiteUpdateCandidate(params: {
  readonly id: string
  readonly installedVersion: string
  readonly versions: readonly CachedVersionRecord[]
  readonly mode: 'auto' | 'manual'
  readonly includeBeta?: boolean
  readonly nowMs: number
  readonly minReleaseAgeMs?: number
}): SuiteCandidateSelection {
  const installed = normalizePluginVersion(params.installedVersion)
  if (!installed) return {}
  const allowPrerelease = params.id === 'together' && params.includeBeta === true
  const minAgeMs = params.mode === 'auto'
    ? (params.minReleaseAgeMs ?? AUTO_UPDATE_MIN_RELEASE_AGE_MS)
    : 0
  const curatedId = isCuratedExtensionId(params.id) ? params.id : undefined

  const newerCandidates = params.versions
    .filter(item => {
      if (!item.hasBundle || item.deprecated) return false
      if (item.prerelease && !allowPrerelease) return false
      const normalized = normalizePluginVersion(item.version)
      if (!normalized) return false
      return comparePluginVersions(normalized, installed) > 0
    })
    .sort((a, b) => comparePluginVersions(b.version, a.version))

  if (newerCandidates.length === 0) return {}

  const eligible: CachedVersionRecord[] = []
  let blockedByTogetherVersion: string | undefined
  for (const item of newerCandidates) {
    if (curatedId && !isExtensionVersionWithinUpperBound(curatedId, item.version)) {
      if (!blockedByTogetherVersion) blockedByTogetherVersion = item.version
      continue
    }
    eligible.push(item)
  }

  if (eligible.length === 0) {
    return blockedByTogetherVersion ? { blockedByTogetherVersion } : {}
  }

  if (minAgeMs <= 0) {
    const best = eligible[0]!
    const publishedMs = parseTimestampMs(best.publishedAt)
    const withinCooldown = publishedMs !== undefined
      ? (params.nowMs - publishedMs) < AUTO_UPDATE_MIN_RELEASE_AGE_MS
      : false
    return {
      targetVersion: best.version,
      ...(best.publishedAt ? { targetPublishedAt: best.publishedAt } : {}),
      ...(best.prerelease ? { targetPrerelease: true } : {}),
      ...(withinCooldown ? { withinReleaseAgeCooldown: true } : {}),
      ...(blockedByTogetherVersion ? { blockedByTogetherVersion } : {}),
    }
  }

  // Auto mode (Strategy A): pick the highest eligible release published >= minAgeMs ago.
  let bestMature: CachedVersionRecord | undefined
  for (const item of eligible) {
    const publishedMs = parseTimestampMs(item.publishedAt)
    if (publishedMs !== undefined && (params.nowMs - publishedMs) >= minAgeMs) {
      bestMature = item
      break
    }
  }

  const newest = eligible[0]!
  const heldBack = bestMature === undefined || comparePluginVersions(newest.version, bestMature.version) > 0
    ? newest
    : undefined

  return {
    ...(bestMature ? {
      targetVersion: bestMature.version,
      ...(bestMature.publishedAt ? { targetPublishedAt: bestMature.publishedAt } : {}),
      ...(bestMature.prerelease ? { targetPrerelease: true } : {}),
    } : {}),
    ...(heldBack ? {
      heldBackVersion: heldBack.version,
      ...(heldBack.publishedAt ? { heldBackPublishedAt: heldBack.publishedAt } : {}),
    } : {}),
    ...(blockedByTogetherVersion ? { blockedByTogetherVersion } : {}),
  }
}

function readDiskCache(cachePath: string | undefined): DiskCacheDocument {
  if (!cachePath) return { schemaVersion: CACHE_SCHEMA_VERSION, packages: {} }
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as Partial<DiskCacheDocument>
    if (parsed?.schemaVersion === CACHE_SCHEMA_VERSION && parsed.packages && typeof parsed.packages === 'object') {
      return { schemaVersion: CACHE_SCHEMA_VERSION, packages: { ...parsed.packages } }
    }
  } catch {
    // Missing or unreadable cache starts fresh.
  }
  return { schemaVersion: CACHE_SCHEMA_VERSION, packages: {} }
}

function writeDiskCache(cachePath: string | undefined, doc: DiskCacheDocument): void {
  if (!cachePath) return
  try {
    mkdirSync(dirname(cachePath), { recursive: true })
    const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(doc), 'utf8')
    renameSync(tmp, cachePath)
  } catch {
    // Cache persistence is best-effort and must never fail update checks.
  }
}

export interface CreateSuiteUpdateCheckerOptions {
  readonly cachePath?: string
  readonly timeoutMs?: number
  readonly fetcher?: typeof fetch
  readonly now?: () => number
  readonly minReleaseAgeMs?: number
}

/**
 * Create a Host-side suite update checker with persistent ETag caching and
 * bounded concurrency.
 */
export function createSuiteUpdateChecker(options: CreateSuiteUpdateCheckerOptions = {}) {
  const fetcher = options.fetcher ?? publicDownload
  const timeoutMs = options.timeoutMs ?? 10_000
  const now = options.now ?? (() => Date.now())
  const minReleaseAgeMs = options.minReleaseAgeMs ?? AUTO_UPDATE_MIN_RELEASE_AGE_MS
  const cache = readDiskCache(options.cachePath)
  const inflight = new Map<string, Promise<{ entry: CachedPackageEntry; cacheStatus: 'fresh' | 'not-modified' | 'cached' }>>()

  async function fetchFromRegistry(
    packageName: string,
    registry: string,
    etag: string | undefined,
  ): Promise<
    | { readonly kind: 'not-modified'; readonly registry: string; readonly etag?: string }
    | { readonly kind: 'fresh'; readonly registry: string; readonly etag?: string; readonly versions: CachedVersionRecord[] }
  > {
    const url = `${registry}${encodePackageName(packageName)}`
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': 'dsh-harness-together',
      ...(etag ? { 'if-none-match': etag } : {}),
    }
    const response = await fetcher(url, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
      cache: 'no-store',
    })
    if (response.status === 304) {
      const nextEtag = response.headers.get('etag') ?? etag
      return {
        kind: 'not-modified',
        registry,
        ...(nextEtag !== undefined ? { etag: nextEtag } : {}),
      }
    }
    if (!response.ok) {
      throw new Error(`Registry ${registry} returned HTTP ${response.status}`)
    }
    const raw = await response.json()
    const versions = extractPackumentVersions(raw)
    const nextEtag = response.headers.get('etag') ?? undefined
    return {
      kind: 'fresh',
      registry,
      ...(nextEtag ? { etag: nextEtag } : {}),
      versions,
    }
  }

  async function refreshPackageMetadata(
    packageName: string,
    mode: 'auto' | 'manual',
    force: boolean,
  ): Promise<{ entry: CachedPackageEntry; cacheStatus: 'fresh' | 'not-modified' | 'cached' }> {
    const existing = cache.packages[packageName]
    const currentMs = now()
    if (!force && mode === 'auto' && existing && (currentMs - existing.fetchedAt) < AUTO_CACHE_DEDUPE_MS) {
      return { entry: existing, cacheStatus: 'cached' }
    }

    const flightKey = `${mode}:${force ? '1' : '0'}:${packageName}`
    const active = inflight.get(flightKey)
    if (active) return active

    const run = (async (): Promise<{ entry: CachedPackageEntry; cacheStatus: 'fresh' | 'not-modified' | 'cached' }> => {
      if (mode === 'manual') {
        // Manual check queries npmjs + npmmirror in parallel so newly published packages
        // appear immediately even before mirror sync finishes.
        const npmEtag = existing?.registry === OFFICIAL_NPM_REGISTRY ? existing.etag : undefined
        const mirrorEtag = existing?.registry === NPMMIRROR_REGISTRY ? existing.etag : undefined
        const [npmRes, mirrorRes] = await Promise.allSettled([
          fetchFromRegistry(packageName, OFFICIAL_NPM_REGISTRY, npmEtag),
          fetchFromRegistry(packageName, NPMMIRROR_REGISTRY, mirrorEtag),
        ])
        const npmVal = npmRes.status === 'fulfilled' ? npmRes.value : undefined
        const mirrorVal = mirrorRes.status === 'fulfilled' ? mirrorRes.value : undefined
        if (!npmVal && !mirrorVal) {
          throw npmRes.status === 'rejected' ? npmRes.reason : new Error('All registries failed')
        }
        const npmVersions = npmVal?.kind === 'fresh' ? npmVal.versions : (npmVal?.kind === 'not-modified' ? (existing?.versions ?? []) : [])
        const mirrorVersions = mirrorVal?.kind === 'fresh' ? mirrorVal.versions : (mirrorVal?.kind === 'not-modified' ? (existing?.versions ?? []) : [])
        const mergedVersions = mergeVersionRecords(npmVersions, mirrorVersions)
        const preferred = npmVal ?? mirrorVal!
        const allNotModified = (!npmVal || npmVal.kind === 'not-modified') && (!mirrorVal || mirrorVal.kind === 'not-modified')
        const entry: CachedPackageEntry = {
          packageName,
          registry: preferred.registry,
          ...(preferred.etag ? { etag: preferred.etag } : {}),
          fetchedAt: now(),
          versions: mergedVersions,
        }
        cache.packages[packageName] = entry
        return { entry, cacheStatus: allNotModified ? 'not-modified' : 'fresh' }
      }

      // Auto mode: prefer npmmirror (fast in CN, ~200ms) with ETag 304, falling back to npmjs on failure.
      const primaryRegistry = existing?.registry === OFFICIAL_NPM_REGISTRY ? OFFICIAL_NPM_REGISTRY : NPMMIRROR_REGISTRY
      const secondaryRegistry = primaryRegistry === NPMMIRROR_REGISTRY ? OFFICIAL_NPM_REGISTRY : NPMMIRROR_REGISTRY
      const primaryEtag = existing?.registry === primaryRegistry ? existing.etag : undefined

      let result:
        | { readonly kind: 'not-modified'; readonly registry: string; readonly etag?: string }
        | { readonly kind: 'fresh'; readonly registry: string; readonly etag?: string; readonly versions: CachedVersionRecord[] }
      try {
        result = await fetchFromRegistry(packageName, primaryRegistry, primaryEtag)
      } catch {
        const secondaryEtag = existing?.registry === secondaryRegistry ? existing.etag : undefined
        result = await fetchFromRegistry(packageName, secondaryRegistry, secondaryEtag)
      }

      if (result.kind === 'not-modified' && existing) {
        const entry: CachedPackageEntry = {
          ...existing,
          registry: result.registry,
          ...(result.etag ? { etag: result.etag } : {}),
          fetchedAt: now(),
        }
        cache.packages[packageName] = entry
        return { entry, cacheStatus: 'not-modified' }
      }

      const versions = result.kind === 'fresh' ? result.versions : (existing?.versions ?? [])
      const entry: CachedPackageEntry = {
        packageName,
        registry: result.registry,
        ...(result.etag ? { etag: result.etag } : {}),
        fetchedAt: now(),
        versions,
      }
      cache.packages[packageName] = entry
      return { entry, cacheStatus: 'fresh' }
    })().finally(() => {
      inflight.delete(flightKey)
    })

    inflight.set(flightKey, run)
    return run
  }

  async function checkOne(
    target: SuiteUpdateTarget,
    mode: 'auto' | 'manual',
    includeBeta: boolean,
    force: boolean,
  ): Promise<SuiteUpdateCheckItem> {
    const allowedPkg = ALLOWED_PACKAGES.get(target.id)
    if (!allowedPkg || allowedPkg !== target.packageName) {
      return {
        id: target.id,
        packageName: target.packageName,
        installedVersion: target.installedVersion,
        cacheStatus: 'error',
        error: 'Package not in suite allowlist',
      }
    }

    try {
      const { entry, cacheStatus } = await refreshPackageMetadata(target.packageName, mode, force)
      const selected = selectSuiteUpdateCandidate({
        id: target.id,
        installedVersion: target.installedVersion,
        versions: entry.versions,
        mode,
        includeBeta,
        nowMs: now(),
        minReleaseAgeMs,
      })
      return {
        id: target.id,
        packageName: target.packageName,
        installedVersion: target.installedVersion,
        ...selected,
        registry: entry.registry,
        cacheStatus,
      }
    } catch (error) {
      // If network fails but we have a prior disk cache, still evaluate locally on auto mode.
      const fallback = cache.packages[target.packageName]
      if (fallback && mode === 'auto') {
        const selected = selectSuiteUpdateCandidate({
          id: target.id,
          installedVersion: target.installedVersion,
          versions: fallback.versions,
          mode,
          includeBeta,
          nowMs: now(),
          minReleaseAgeMs,
        })
        return {
          id: target.id,
          packageName: target.packageName,
          installedVersion: target.installedVersion,
          ...selected,
          registry: fallback.registry,
          cacheStatus: 'cached',
        }
      }
      return {
        id: target.id,
        packageName: target.packageName,
        installedVersion: target.installedVersion,
        cacheStatus: 'error',
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async function check(request: SuiteUpdateCheckRequest): Promise<SuiteUpdateCheckResponse> {
    const mode = request.mode
    const includeBeta = request.includeBeta === true
    const force = request.force === true
    const results: SuiteUpdateCheckItem[] = new Array(request.packages.length)
    let cursor = 0

    const worker = async (): Promise<void> => {
      while (cursor < request.packages.length) {
        const index = cursor++
        const target = request.packages[index]!
        results[index] = await checkOne(target, mode, includeBeta, force)
      }
    }

    const workers = Array.from({ length: Math.min(MAX_CONCURRENCY, Math.max(1, request.packages.length)) }, () => worker())
    await Promise.all(workers)
    writeDiskCache(options.cachePath, cache)

    return suiteUpdateCheckResponseSchema.parse({
      checkedAt: new Date(now()).toISOString(),
      mode,
      minReleaseAgeMs: mode === 'auto' ? minReleaseAgeMs : 0,
      items: results,
    })
  }

  return { check }
}
