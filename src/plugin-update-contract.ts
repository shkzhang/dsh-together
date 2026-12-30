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
/** Authenticated POST endpoint for suite-wide (Together + installed extensions) update checks. */
export const PLUGIN_AUTO_UPDATE_CHECK_ROUTE = '/api/federated-harness/plugin-auto-update-check'
/** Background automatic update check interval (6 hours). */
export const AUTO_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000
/** Minimum release age (24 hours) required before automatic update notifications trigger. */
export const AUTO_UPDATE_MIN_RELEASE_AGE_MS = 24 * 60 * 60 * 1000
/** Delay after DSH client startup before running the initial automatic update check. */
export const AUTO_UPDATE_STARTUP_DELAY_MS = 18_000
/** Authenticated POST endpoint to add user-confirmed exact versions to `minimumReleaseAgeExclude`. */
export const PLUGIN_RELEASE_AGE_EXEMPT_ROUTE = '/api/federated-harness/plugin-release-age-exempt'
/** Read-only, authenticated diagnostic for unnamed pnpm removal conflicts. */
export const PLUGIN_RELEASE_AGE_DIAGNOSE_ROUTE = '/api/federated-harness/plugin-release-age-diagnose'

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

/** Valid npm package name (scoped or unscoped, no wildcards or path traversal). */
export const NPM_PACKAGE_NAME_RE = /^(?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+$/u

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/gu
const RELEASE_AGE_CODES = [
  'ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION',
  'ERR_PNPM_NO_MATURE_MATCHING_VERSION',
  'ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED',
] as const

export type ReleaseAgeErrorCode = (typeof RELEASE_AGE_CODES)[number]

export interface ReleaseAgeViolation {
  readonly name: string
  readonly version: string
  readonly spec: string
  readonly publishedAt?: string
}

export interface ReleaseAgeFailureInfo {
  readonly code: ReleaseAgeErrorCode
  readonly packages: readonly ReleaseAgeViolation[]
  readonly cutoff?: string
  /** Count reported by the resolver, not a list of identified packages. */
  readonly violationCount?: number
  /** Some names were present, but the log and the reported count disagree. */
  readonly incomplete?: true
}

/** Exact `name@version` entry submitted for user-confirmed `minimumReleaseAgeExclude` exemption. */
export const releaseAgeExemptEntrySchema = z.object({
  name: z.string().regex(NPM_PACKAGE_NAME_RE, 'Invalid npm package name'),
  version: pluginSemverSchema.transform(value => value.replace(/^v/u, '')),
})

export type ReleaseAgeExemptEntry = z.infer<typeof releaseAgeExemptEntrySchema>

/** A partial diagnosis is not actionable; the client also checks the original count. */
export const releaseAgeDiagnosisSchema = z.object({
  entries: z.array(releaseAgeExemptEntrySchema).max(50),
})

/** Request payload for `PLUGIN_RELEASE_AGE_EXEMPT_ROUTE`. */
export const releaseAgeExemptRequestSchema = z.object({
  entries: z.array(releaseAgeExemptEntrySchema).min(1).max(50),
  targetSpec: releaseAgeExemptEntrySchema.optional(),
  diagnosed: z.literal(true).optional(),
})

export type ReleaseAgeExemptRequest = z.infer<typeof releaseAgeExemptRequestSchema>

/** Response payload returned by `PLUGIN_RELEASE_AGE_EXEMPT_ROUTE`. */
export const releaseAgeExemptResponseSchema = z.object({
  ok: z.literal(true),
  profileDir: z.string(),
  workspaceFile: z.string(),
  added: z.array(z.string()),
  alreadyExcluded: z.array(z.string()),
  skipped: z.array(z.string()),
})

export type ReleaseAgeExemptResponse = z.infer<typeof releaseAgeExemptResponseSchema>

function normalizePnpmText(raw: string): string {
  return raw
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\\n/gu, '\n')
    .replace(/\\"/gu, '"')
    .replace(/\r\n/gu, '\n')
}

function addViolation(
  out: ReleaseAgeViolation[],
  seen: Set<string>,
  rawName: string,
  rawVersion: string,
  publishedAt?: string,
): void {
  const name = rawName.trim().replace(/^['"`]|['"`]$/gu, '')
  const version = normalizePluginVersion(rawVersion.trim().replace(/^['"`]|['"`]$/gu, ''))
  if (!name || !version || !NPM_PACKAGE_NAME_RE.test(name)) return
  const spec = `${name}@${version}`
  if (seen.has(spec)) return
  seen.add(spec)
  out.push({
    name,
    version,
    spec,
    ...(publishedAt ? { publishedAt } : {}),
  })
}

/**
 * Detect pnpm 11/12 release-age supply-chain rejections from combined error detail / logs
 * and extract every named `package@exactVersion` violation.
 */
export function parseReleaseAgeFailure(rawText: string | undefined): ReleaseAgeFailureInfo | undefined {
  if (!rawText) return undefined
  const text = normalizePnpmText(rawText)
  const code = RELEASE_AGE_CODES.find(candidate => text.includes(candidate))
  if (!code) return undefined

  const packages: ReleaseAgeViolation[] = []
  const seen = new Set<string>()

  // Pattern 1 (pnpm 11.20+ lockfile supply-chain verification):
  // `@harness-together/goal-plus@0.1.3 was published at 2026-12-24T07:51:37.409Z, within the minimumReleaseAge cutoff (...)`
  const lockfileViolationRe = /((?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+)@([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\s+was\s+published\s+at\s+([^\s,)]+),?[ \t]+within the minimumReleaseAge cutoff/giu
  for (const match of text.matchAll(lockfileViolationRe)) {
    addViolation(packages, seen, match[1] ?? '', match[2] ?? '', match[3]?.trim())
  }

  // Pattern 2 (pnpm resolver / exact-version age refusal):
  // `Version 0.1.27-beta.6 (released ...) of dsh-harness-together does not meet the minimumReleaseAge constraint`
  const versionOfRe = /Version\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\s*(?:\([^)]*\))?\s+of\s+((?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+)\s+does\s+not\s+meet\s+the\s+minimumReleaseAge/giu
  for (const match of text.matchAll(versionOfRe)) {
    addViolation(packages, seen, match[2] ?? '', match[1] ?? '')
  }

  // Pattern 3 (compact spec refusal):
  // `<pkg>@<version> does not meet the minimumReleaseAge` or `<pkg>@<version> ... minimumReleaseAge`
  const specConstraintRe = /((?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+)@([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\s+(?:does\s+not\s+meet|violates|failed)\s+[^\n]*minimumReleaseAge/giu
  for (const match of text.matchAll(specConstraintRe)) {
    addViolation(packages, seen, match[1] ?? '', match[2] ?? '')
  }

  const countMatch = /\b(\d+) resolution-policy violations? (?:was|were) produced/iu.exec(text)
  const incomplete = countMatch && packages.length > 0 && packages.length !== Number(countMatch[1])
  const cutoffMatch = /minimumReleaseAge\s+cutoff\s*\(([^)\s]+)\)/iu.exec(text)
  return {
    code,
    // A truncated log can name only part of the set. Never offer a partial exemption.
    packages: incomplete ? [] : packages,
    ...(incomplete ? { incomplete: true } : {}),
    ...(countMatch ? { violationCount: Number(countMatch[1]) } : {}),
    ...(cutoffMatch?.[1] ? { cutoff: cutoffMatch[1] } : {}),
  }
}

/** Package descriptor submitted by the client for suite-wide update checking. */
export const suiteUpdateTargetSchema = z.object({
  id: z.string().min(1).max(64),
  packageName: z.string().regex(NPM_PACKAGE_NAME_RE, 'Invalid npm package name'),
  installedVersion: pluginSemverSchema.transform(value => value.replace(/^v/u, '')),
})

export type SuiteUpdateTarget = z.infer<typeof suiteUpdateTargetSchema>

/** Request payload for `PLUGIN_AUTO_UPDATE_CHECK_ROUTE`. */
export const suiteUpdateCheckRequestSchema = z.object({
  mode: z.enum(['auto', 'manual']),
  includeBeta: z.boolean().optional(),
  force: z.boolean().optional(),
  packages: z.array(suiteUpdateTargetSchema).max(20),
})

export type SuiteUpdateCheckRequest = z.infer<typeof suiteUpdateCheckRequestSchema>

/** Evaluated update status for one installed package in the suite. */
export const suiteUpdateCheckItemSchema = z.object({
  id: z.string().min(1),
  packageName: z.string().regex(NPM_PACKAGE_NAME_RE),
  installedVersion: z.string(),
  targetVersion: z.string().optional(),
  targetPublishedAt: z.string().optional(),
  targetPrerelease: z.boolean().optional(),
  withinReleaseAgeCooldown: z.boolean().optional(),
  heldBackVersion: z.string().optional(),
  heldBackPublishedAt: z.string().optional(),
  blockedByTogetherVersion: z.string().optional(),
  registry: z.string().optional(),
  cacheStatus: z.enum(['fresh', 'not-modified', 'cached', 'error']),
  error: z.string().optional(),
})

export type SuiteUpdateCheckItem = z.infer<typeof suiteUpdateCheckItemSchema>

/** Response payload returned by `PLUGIN_AUTO_UPDATE_CHECK_ROUTE`. */
export const suiteUpdateCheckResponseSchema = z.object({
  checkedAt: z.string(),
  mode: z.enum(['auto', 'manual']),
  minReleaseAgeMs: z.number().nonnegative(),
  items: z.array(suiteUpdateCheckItemSchema),
})

export type SuiteUpdateCheckResponse = z.infer<typeof suiteUpdateCheckResponseSchema>
