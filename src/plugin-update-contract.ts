/** Release metadata shared by the settings panel and its read-only Host routes. */
import { z } from 'zod'

declare const __TOGETHER_VERSION__: string

/** Package name published to npm and registered in DSH profiles. */
export const PLUGIN_PACKAGE_NAME = 'dsh-harness-together'
/** Version of the package that produced this bundle. */
export const PLUGIN_VERSION = __TOGETHER_VERSION__
/** Public repository used by the settings GitHub action and release links. */
export const PLUGIN_REPOSITORY_URL = 'https://github.com/shkzhang/dsh-together'
/** Issue tracker opened by the settings feedback action. */
export const PLUGIN_FEEDBACK_URL = `${PLUGIN_REPOSITORY_URL}/issues`
/** Authenticated GET endpoint for a user-requested stable release lookup. */
export const PLUGIN_UPDATE_ROUTE = '/api/federated-harness/plugin-update'
/** Authenticated GET endpoint for multi-version release & changelog catalog lookup. */
export const PLUGIN_RELEASES_ROUTE = '/api/federated-harness/plugin-releases'

const STABLE_SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u
const FULL_SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/u

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly (number | string)[]
}

function parseSemver(input: string): ParsedSemver | undefined {
  const match = FULL_SEMVER_RE.exec(input.trim())
  if (!match) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined
  const rawPre = match[4]
  const prerelease: (number | string)[] = []
  if (rawPre !== undefined) {
    for (const part of rawPre.split('.')) {
      if (/^(?:0|[1-9]\d*)$/u.test(part)) {
        const numeric = Number(part)
        if (!Number.isSafeInteger(numeric)) return undefined
        prerelease.push(numeric)
      } else {
        prerelease.push(part)
      }
    }
  }
  return { major, minor, patch, prerelease }
}

/** Normalize a valid semver tag by stripping any leading `v`. */
export function normalizePluginVersion(input: string): string | undefined {
  const trimmed = input.trim()
  if (parseSemver(trimmed) === undefined) return undefined
  return trimmed.replace(/^v/u, '')
}

/** Return whether a valid semver string carries a prerelease suffix (e.g. `-beta.1`). */
export function isPrereleaseVersion(version: string): boolean {
  const parsed = parseSemver(version)
  return parsed !== undefined && parsed.prerelease.length > 0
}

/** Stable releases use three non-negative safe integers, with an optional v prefix. */
export const pluginReleaseSchema = z.object({
  tag: z.string().regex(STABLE_SEMVER_RE)
    .refine(tag => tag.replace(/^v/u, '').split('.').every(part => Number.isSafeInteger(Number(part)))),
})

/** Stable release tag admitted by both the Host response and Client decoder. */
export type PluginRelease = z.infer<typeof pluginReleaseSchema>

/** Full SemVer string (stable or prerelease) with optional leading `v`. */
export const pluginSemverSchema = z.string().refine(value => parseSemver(value) !== undefined, 'Invalid semver version')

/** One release entry in the multi-version catalog (stable or prerelease). */
export const pluginReleaseEntrySchema = z.object({
  version: pluginSemverSchema.transform(value => value.replace(/^v/u, '')),
  tag: pluginSemverSchema.transform(value => value.startsWith('v') ? value : `v${value}`),
  prerelease: z.boolean(),
  publishedAt: z.string().optional(),
  summary: z.string().optional(),
  summaryEn: z.string().optional(),
  url: z.string().optional(),
  source: z.enum(['github', 'npm', 'local']),
})

export type PluginReleaseEntry = z.infer<typeof pluginReleaseEntrySchema>

/** Aggregated multi-version catalog returned by `PLUGIN_RELEASES_ROUTE`. */
export const pluginReleaseCatalogSchema = z.object({
  latestStable: pluginSemverSchema.transform(value => value.replace(/^v/u, '')).optional(),
  latestBeta: pluginSemverSchema.transform(value => value.replace(/^v/u, '')).optional(),
  releases: z.array(pluginReleaseEntrySchema),
  mirrorSynced: z.record(z.string(), z.boolean()).optional(),
})

export type PluginReleaseCatalog = z.infer<typeof pluginReleaseCatalogSchema>

/**
 * Compare two SemVer versions (including prerelease precedence per SemVer 2.0.0).
 * @returns `-1` if `a < b`, `0` if equal, `1` if `a > b`.
 */
export function comparePluginVersions(a: string, b: string): -1 | 0 | 1 {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (!left || !right) throw new Error('Invalid package version')
  if (left.major !== right.major) return left.major < right.major ? -1 : 1
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1
  const lPre = left.prerelease
  const rPre = right.prerelease
  if (lPre.length === 0 && rPre.length === 0) return 0
  if (lPre.length === 0) return 1
  if (rPre.length === 0) return -1
  const len = Math.max(lPre.length, rPre.length)
  for (let i = 0; i < len; i += 1) {
    const lv = lPre[i]
    const rv = rPre[i]
    if (lv === undefined) return -1
    if (rv === undefined) return 1
    if (lv === rv) continue
    if (typeof lv === 'number' && typeof rv === 'number') return lv < rv ? -1 : 1
    if (typeof lv === 'number') return -1
    if (typeof rv === 'number') return 1
    return lv < rv ? -1 : 1
  }
  return 0
}

/**
 * Compare validated versions numerically (supports stable and prerelease builds).
 * @param current - The built package version.
 * @param latest - A published release version with an optional v prefix.
 * @returns Whether the published version is newer, equal, or older than the running build.
 */
export function pluginUpdateState(current: string, latest: string): 'available' | 'current' | 'ahead' {
  const cmp = comparePluginVersions(current, latest)
  if (cmp < 0) return 'available'
  if (cmp > 0) return 'ahead'
  return 'current'
}

export interface RelativeChangelog {
  readonly direction: 'upgrade' | 'downgrade' | 'same'
  readonly from: string
  readonly to: string
  readonly entries: readonly PluginReleaseEntry[]
}

/**
 * Summarize release entries between `currentVersion` and `targetVersion`.
 * - Upgrade (`target > current`): changes introduced in `(current, target]`, newest first.
 * - Downgrade/rollback (`target < current`): changes in `(target, current]` that rolling back will revert, newest first.
 * - Same (`target === current`): the entry for `currentVersion` when available.
 */
export function summarizeChangelogBetween(
  currentVersion: string,
  targetVersion: string,
  releases: readonly PluginReleaseEntry[],
): RelativeChangelog {
  const from = normalizePluginVersion(currentVersion)
  const to = normalizePluginVersion(targetVersion)
  if (!from || !to) {
    return { direction: 'same', from: currentVersion, to: targetVersion, entries: [] }
  }
  const cmp = comparePluginVersions(from, to)
  const includePrereleases = isPrereleaseVersion(from) || isPrereleaseVersion(to)
  const sorted = [...releases]
    .filter(entry => normalizePluginVersion(entry.version) !== undefined)
    .sort((a, b) => comparePluginVersions(b.version, a.version))

  if (cmp === 0) {
    const exact = sorted.find(entry => comparePluginVersions(entry.version, from) === 0)
    return { direction: 'same', from, to, entries: exact ? [exact] : [] }
  }

  if (cmp < 0) {
    const entries = sorted.filter(entry => {
      if (comparePluginVersions(entry.version, from) <= 0) return false
      if (comparePluginVersions(entry.version, to) > 0) return false
      if (entry.prerelease && !includePrereleases) return false
      if (entry.prerelease && comparePluginVersions(entry.version, to) !== 0 && !isPrereleaseVersion(from)) return false
      return true
    })
    return { direction: 'upgrade', from, to, entries }
  }

  const entries = sorted.filter(entry => {
    if (comparePluginVersions(entry.version, to) <= 0) return false
    if (comparePluginVersions(entry.version, from) > 0) return false
    if (entry.prerelease && !includePrereleases) return false
    if (entry.prerelease && comparePluginVersions(entry.version, from) !== 0 && !isPrereleaseVersion(to)) return false
    return true
  })
  return { direction: 'downgrade', from, to, entries }
}
