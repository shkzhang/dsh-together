/**
 * Suite-level compatibility manifest between `dsh-harness-together` and its
 * curated companion extensions.
 *
 * Design rules:
 * - Tightly coupled extensions (`dsh-orbit`, `dsh-intelligent-ui`) declare both
 *   `minVersion` and an exclusive upper bound (`maxExclusiveVersion`) aligned to
 *   their minor contract band, so an older Together will never install or upgrade
 *   into an extension minor that requires newer Host APIs.
 * - Loosely coupled extensions (`dsh-style-plus`, `dsh-side-chat`,
 *   `dsh-smart-titles`, `dsh-goal-plus`) declare `minVersion` for one-click sync
 *   while remaining forward-compatible across newer releases.
 */
import {
  comparePluginVersions,
  isPrereleaseVersion,
  normalizePluginVersion,
} from './plugin-update-contract.ts'

export const CURATED_EXTENSIONS = [
  'dsh-orbit',
  'dsh-cc-switch',
  'dsh-side-chat',
  'dsh-smart-titles',
  'dsh-goal-plus',
  'dsh-intelligent-ui',
  'dsh-style-plus',
  'dsh-rewind',
  'dsh-remote-ssh',
] as const

export type CuratedExtension = typeof CURATED_EXTENSIONS[number]

export interface ExtensionCompatRule {
  readonly packageName: string
  /** Minimum recommended version matched to this Together release. */
  readonly minVersion: string
  /**
   * Exclusive upper bound (semver minor band) for tightly coupled extensions.
   * Omitted for loosely coupled extensions that keep backwards compatibility.
   */
  readonly maxExclusiveVersion?: string
  readonly coupling: 'tight' | 'loose'
}

export const EXTENSION_COMPAT_MANIFEST: Readonly<Record<CuratedExtension, ExtensionCompatRule>> = Object.freeze({
  'dsh-orbit': Object.freeze({
    packageName: '@harness-together/orbit',
    minVersion: '0.2.1',
    maxExclusiveVersion: '0.3.0',
    coupling: 'tight',
  }),
  'dsh-cc-switch': Object.freeze({
    packageName: '@harness-together/cc-switch',
    minVersion: '0.4.3',
    coupling: 'loose',
  }),
  'dsh-intelligent-ui': Object.freeze({
    packageName: '@harness-together/intelligent-ui',
    minVersion: '0.16.2',
    maxExclusiveVersion: '0.17.0',
    coupling: 'tight',
  }),
  'dsh-style-plus': Object.freeze({
    packageName: '@harness-together/style-plus',
    minVersion: '0.20.5',
    coupling: 'loose',
  }),
  'dsh-side-chat': Object.freeze({
    packageName: '@harness-together/side-chat',
    minVersion: '0.1.3',
    coupling: 'loose',
  }),
  'dsh-smart-titles': Object.freeze({
    packageName: '@harness-together/smart-titles',
    minVersion: '0.1.4',
    coupling: 'loose',
  }),
  'dsh-goal-plus': Object.freeze({
    packageName: '@harness-together/goal-plus',
    minVersion: '0.1.4',
    coupling: 'loose',
  }),
  'dsh-rewind': Object.freeze({
    packageName: '@harness-together/rewind',
    minVersion: '0.1.1',
    coupling: 'loose',
  }),
  'dsh-remote-ssh': Object.freeze({
    packageName: '@harness-together/remote-ssh',
    minVersion: '0.4.0',
    coupling: 'loose',
  }),
})

export interface CompatVersionCandidate {
  readonly version: string
  readonly bundle: boolean
  readonly prerelease: boolean
  readonly incompatible?: object
  readonly deprecated?: string
}

/** Return the human-readable compatibility range for a curated extension. */
export function formatExtensionCompatRange(name: CuratedExtension): string {
  const rule = EXTENSION_COMPAT_MANIFEST[name]
  return rule.maxExclusiveVersion
    ? `>=${rule.minVersion} <${rule.maxExclusiveVersion}`
    : `>=${rule.minVersion}`
}

/** Return true if `version` is strictly older than this Together release's `minVersion`. */
export function isExtensionVersionBelowMin(name: CuratedExtension, version: string | undefined): boolean {
  const normalized = version ? normalizePluginVersion(version) : undefined
  if (!normalized) return false
  return comparePluginVersions(normalized, EXTENSION_COMPAT_MANIFEST[name].minVersion) < 0
}

/** Return true if `version` meets or exceeds the exclusive upper bound for a tightly coupled extension. */
export function isExtensionVersionAboveRange(name: CuratedExtension, version: string | undefined): boolean {
  const maxExclusive = EXTENSION_COMPAT_MANIFEST[name].maxExclusiveVersion
  if (!maxExclusive) return false
  const normalized = version ? normalizePluginVersion(version) : undefined
  if (!normalized) return false
  return comparePluginVersions(normalized, maxExclusive) >= 0
}

/** Return true if `version` does not exceed this Together release's supported upper bound. */
export function isExtensionVersionWithinUpperBound(name: CuratedExtension, version: string | undefined): boolean {
  return !isExtensionVersionAboveRange(name, version)
}

/** Return true if `version` is a stable version inside `[minVersion, maxExclusiveVersion)`. */
export function isExtensionVersionCompatible(name: CuratedExtension, version: string | undefined): boolean {
  const normalized = version ? normalizePluginVersion(version) : undefined
  if (!normalized || isPrereleaseVersion(normalized)) return false
  if (isExtensionVersionBelowMin(name, normalized)) return false
  if (isExtensionVersionAboveRange(name, normalized)) return false
  return true
}

/**
 * Pick the highest eligible stable bundle release from a registry version list.
 * When `enforceUpperBound` is true (default), versions >= `maxExclusiveVersion`
 * are excluded from `best` and reported via `blockedNewer` so the UI can tell
 * the user to update Together first.
 */
export function selectCompatibleExtensionCandidate<T extends CompatVersionCandidate>(
  name: CuratedExtension,
  versions: readonly T[],
  options?: {
    readonly installed?: string
    readonly enforceUpperBound?: boolean
  },
): {
  readonly best?: T
  readonly blockedNewer?: T
} {
  const enforceUpperBound = options?.enforceUpperBound !== false
  const installed = options?.installed ? normalizePluginVersion(options.installed) : undefined

  const eligible = versions
    .filter(item => {
      if (!item.bundle || item.prerelease || item.incompatible !== undefined || item.deprecated !== undefined) {
        return false
      }
      const normalized = normalizePluginVersion(item.version)
      if (!normalized || isPrereleaseVersion(normalized)) return false
      if (installed && comparePluginVersions(normalized, installed) <= 0) return false
      return true
    })
    .sort((a, b) => comparePluginVersions(b.version, a.version))

  if (eligible.length === 0) return {}

  if (!enforceUpperBound) {
    return { best: eligible[0]! }
  }

  let best: T | undefined
  let blockedNewer: T | undefined
  for (const item of eligible) {
    if (isExtensionVersionWithinUpperBound(name, item.version)) {
      if (!best) best = item
    } else if (!blockedNewer) {
      blockedNewer = item
    }
  }
  return {
    ...(best ? { best } : {}),
    ...(blockedNewer ? { blockedNewer } : {}),
  }
}
