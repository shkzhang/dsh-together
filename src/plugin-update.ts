/** On-demand lookup of Together's public GitHub releases, npm versions, and bilingual changelogs. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  PLUGIN_PACKAGE_NAME,
  PLUGIN_REPOSITORY_URL,
  comparePluginVersions,
  isPrereleaseVersion,
  normalizePluginVersion,
  pluginReleaseCatalogSchema,
  pluginReleaseSchema,
  type PluginRelease,
  type PluginReleaseCatalog,
  type PluginReleaseEntry,
} from './plugin-update-contract.ts'
import { publicDownload } from './public-download.ts'

const GITHUB_RELEASES_API = 'https://api.github.com/repos/shkzhang/dsh-together/releases'
const NPM_REGISTRY_DOC = `https://registry.npmjs.org/${PLUGIN_PACKAGE_NAME}`
const NPMMIRROR_REGISTRY_DOC = `https://registry.npmmirror.com/${PLUGIN_PACKAGE_NAME}`
const NPMMIRROR_SYNC_URL = `https://registry-direct.npmmirror.com/${PLUGIN_PACKAGE_NAME}/sync?sync_upstream=true`

const githubReleaseSchema = z.object({ tag_name: z.string(), draft: z.literal(false), prerelease: z.literal(false) })
const githubReleaseListItemSchema = z.object({
  tag_name: z.string(),
  draft: z.boolean().optional(),
  prerelease: z.boolean().optional(),
  published_at: z.string().nullable().optional(),
  body: z.string().nullable().optional(),
})
const npmPackumentSchema = z.object({
  'dist-tags': z.record(z.string(), z.string()).optional(),
  versions: z.record(z.string(), z.unknown()).optional(),
  time: z.record(z.string(), z.string()).optional(),
})

/**
 * Read a stable release from the fixed upstream repository; no artifacts are downloaded or installed.
 * @param timeoutMs - Deadline for the response and its JSON body.
 * @param fetcher - HTTP client, injectable for offline tests.
 * @returns The validated stable release tag; HTTP, timeout, and malformed responses reject.
 */
export async function checkPluginUpdate(timeoutMs: number, fetcher: typeof fetch = publicDownload): Promise<PluginRelease> {
  const response = await fetcher(`${GITHUB_RELEASES_API}/latest`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-harness-together' },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
    cache: 'no-store',
  })
  if (!response.ok) throw new Error(`GitHub release lookup failed: HTTP ${response.status}`)
  const release = githubReleaseSchema.parse(await response.json())
  return pluginReleaseSchema.parse({ tag: release.tag_name })
}

/** Strip installation boilerplate and compare footer from GitHub release notes. */
export function cleanReleaseNotes(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  let text = raw.replace(/\r\n/gu, '\n').trim()
  const installIdx = text.search(/^##\s+(?:Installation|安装方式)\b/imu)
  if (installIdx !== -1) text = text.slice(0, installIdx).trim()
  text = text.replace(/\n?\*\*Full Changelog\*\*:.*$/imu, '').trim()
  text = text.replace(/^##\s+What's Changed\s*\n+/iu, '').trim()
  if (!text) return undefined
  return text.length > 2400 ? `${text.slice(0, 2400).trimEnd()}…` : text
}

function stripHtmlToPlainLines(html: string): string {
  const withBreaks = html
    .replace(/<li[^>]*>/giu, '\n- ')
    .replace(/<\/(?:li|p|div|tr|h[1-6])>/giu, '\n')
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<code[^>]*>(.*?)<\/code>/giu, '`$1`')
    .replace(/<strong[^>]*>(.*?)<\/strong>/giu, '$1')
    .replace(/<[^>]+>/gu, '')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
  return withBreaks
    .split('\n')
    .map(line => line.replace(/[ \t]+/gu, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

/** Parse `<details><summary>YYYY-MM-DD · vX.Y.Z · ...</summary>...</details>` entries from local READMEs. */
export function parseReadmeReleases(markdown: string): ReadonlyMap<string, { readonly publishedAt?: string; readonly summary: string }> {
  const entries = new Map<string, { readonly publishedAt?: string; readonly summary: string }>()
  const pattern = /<details[^>]*>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/giu
  for (const match of markdown.matchAll(pattern)) {
    const rawSummary = stripHtmlToPlainLines(match[1] ?? '').replace(/\s+/gu, ' ').trim()
    const versionMatch = /\bv((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?)\b/u.exec(rawSummary)
    if (!versionMatch) continue
    const version = normalizePluginVersion(versionMatch[1] ?? '')
    if (!version || entries.has(version)) continue
    const dateMatch = /^(\d{4}-\d{2}-\d{2})\b/u.exec(rawSummary)
    const headline = rawSummary.split(' · ').slice(2).join(' · ').trim()
    const body = stripHtmlToPlainLines(match[2] ?? '')
    const summary = [headline, body].filter(Boolean).join('\n').trim()
    if (!summary) continue
    entries.set(version, {
      ...(dateMatch?.[1] ? { publishedAt: `${dateMatch[1]}T00:00:00.000Z` } : {}),
      summary,
    })
  }
  return entries
}

function readLocalReadmeCatalog(packageRoot: string | undefined): {
  readonly zh: ReadonlyMap<string, { readonly publishedAt?: string; readonly summary: string }>
  readonly en: ReadonlyMap<string, { readonly publishedAt?: string; readonly summary: string }>
} {
  if (!packageRoot) return { zh: new Map(), en: new Map() }
  const load = (filename: string) => {
    try { return parseReadmeReleases(readFileSync(join(packageRoot, filename), 'utf8')) }
    catch { return new Map<string, { readonly publishedAt?: string; readonly summary: string }>() }
  }
  return { zh: load('README.md'), en: load('README.en.md') }
}

interface MutableReleaseRecord {
  version: string
  prerelease: boolean
  publishedAt?: string
  summary?: string
  summaryEn?: string
  url?: string
  source: 'github' | 'npm' | 'local'
}

/**
 * Query GitHub Releases, npm, npmmirror, and local bundled README changelogs in parallel.
 * Partial source failures degrade gracefully so offline/China-mainland users still get usable version lists and changelogs.
 */
export async function fetchPluginReleaseCatalog(
  timeoutMs: number,
  fetcher: typeof fetch = publicDownload,
  options?: { readonly packageRoot?: string; readonly triggerMirrorSync?: boolean },
): Promise<PluginReleaseCatalog> {
  const signal = AbortSignal.timeout(timeoutMs)

  const fetchGithub = async () => {
    const response = await fetcher(`${GITHUB_RELEASES_API}?per_page=30`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-harness-together' },
      signal,
      redirect: 'error',
      cache: 'no-store',
    })
    if (!response.ok) throw new Error(`GitHub releases HTTP ${response.status}`)
    const raw = await response.json()
    if (!Array.isArray(raw)) throw new Error('GitHub releases payload is not an array')
    const items: z.infer<typeof githubReleaseListItemSchema>[] = []
    for (const item of raw) {
      const parsed = githubReleaseListItemSchema.safeParse(item)
      if (parsed.success && parsed.data.draft !== true) {
        items.push(parsed.data)
      }
    }
    return items
  }

  const fetchPackument = async (url: string) => {
    const response = await fetcher(url, {
      headers: { accept: 'application/json', 'user-agent': 'dsh-harness-together' },
      signal,
      redirect: 'follow',
      cache: 'no-store',
    })
    if (!response.ok) throw new Error(`Registry HTTP ${response.status}`)
    return npmPackumentSchema.parse(await response.json())
  }

  const [githubResult, npmResult, mirrorResult] = await Promise.allSettled([
    fetchGithub(),
    fetchPackument(NPM_REGISTRY_DOC),
    fetchPackument(NPMMIRROR_REGISTRY_DOC),
  ])

  const local = readLocalReadmeCatalog(options?.packageRoot)
  const records = new Map<string, MutableReleaseRecord>()

  const upsert = (version: string, patch: Partial<Omit<MutableReleaseRecord, 'version'>>) => {
    const existing = records.get(version)
    if (!existing) {
      records.set(version, {
        version,
        prerelease: patch.prerelease ?? isPrereleaseVersion(version),
        source: patch.source ?? 'npm',
        ...(patch.publishedAt ? { publishedAt: patch.publishedAt } : {}),
        ...(patch.summary ? { summary: patch.summary } : {}),
        ...(patch.summaryEn ? { summaryEn: patch.summaryEn } : {}),
        ...(patch.url ? { url: patch.url } : {}),
      })
      return
    }
    if (patch.prerelease !== undefined) existing.prerelease = existing.prerelease || patch.prerelease
    if (patch.publishedAt && !existing.publishedAt) existing.publishedAt = patch.publishedAt
    if (patch.summary && !existing.summary) existing.summary = patch.summary
    if (patch.summaryEn && !existing.summaryEn) existing.summaryEn = patch.summaryEn
    if (patch.url && !existing.url) existing.url = patch.url
    if (patch.source === 'github') existing.source = 'github'
  }

  if (githubResult.status === 'fulfilled') {
    for (const item of githubResult.value) {
      const version = normalizePluginVersion(item.tag_name)
      if (!version) continue
      const notes = cleanReleaseNotes(item.body)
      upsert(version, {
        prerelease: Boolean(item.prerelease) || isPrereleaseVersion(version),
        ...(item.published_at ? { publishedAt: item.published_at } : {}),
        ...(notes ? { summary: notes, summaryEn: notes } : {}),
        url: `${PLUGIN_REPOSITORY_URL}/releases/tag/v${version}`,
        source: 'github',
      })
    }
  }

  const npmDoc = npmResult.status === 'fulfilled' ? npmResult.value : undefined
  const mirrorDoc = mirrorResult.status === 'fulfilled' ? mirrorResult.value : undefined
  const mirrorVersions = new Set<string>()
  if (mirrorDoc?.versions) {
    for (const rawVer of Object.keys(mirrorDoc.versions)) {
      const normalized = normalizePluginVersion(rawVer)
      if (normalized) mirrorVersions.add(normalized)
    }
  }

  for (const doc of [npmDoc, mirrorDoc]) {
    if (!doc?.versions) continue
    for (const rawVer of Object.keys(doc.versions)) {
      const version = normalizePluginVersion(rawVer)
      if (!version) continue
      const publishedAt = doc.time?.[rawVer] ?? doc.time?.[version]
      upsert(version, {
        prerelease: isPrereleaseVersion(version),
        ...(publishedAt ? { publishedAt } : {}),
        url: `${PLUGIN_REPOSITORY_URL}/releases/tag/v${version}`,
        source: 'npm',
      })
    }
  }

  // Fill in rich bilingual changelogs from bundled README.md / README.en.md when GitHub notes are absent.
  for (const [version, entry] of local.zh) {
    const existing = records.get(version)
    if (existing) {
      if (!existing.summary) existing.summary = entry.summary
      if (!existing.publishedAt && entry.publishedAt) existing.publishedAt = entry.publishedAt
    } else {
      upsert(version, {
        prerelease: isPrereleaseVersion(version),
        ...(entry.publishedAt ? { publishedAt: entry.publishedAt } : {}),
        summary: entry.summary,
        url: `${PLUGIN_REPOSITORY_URL}/releases/tag/v${version}`,
        source: 'local',
      })
    }
  }
  for (const [version, entry] of local.en) {
    const existing = records.get(version)
    if (existing && !existing.summaryEn) existing.summaryEn = entry.summary
  }

  const releases: PluginReleaseEntry[] = [...records.values()]
    .sort((a, b) => comparePluginVersions(b.version, a.version))
    .slice(0, 40)
    .map(record => ({
      version: record.version,
      tag: `v${record.version}`,
      prerelease: record.prerelease,
      ...(record.publishedAt ? { publishedAt: record.publishedAt } : {}),
      ...(record.summary ? { summary: record.summary } : {}),
      ...(record.summaryEn ? { summaryEn: record.summaryEn } : {}),
      ...(record.url ? { url: record.url } : {}),
      source: record.source,
    }))

  const stableTag = normalizePluginVersion(npmDoc?.['dist-tags']?.latest ?? mirrorDoc?.['dist-tags']?.latest ?? '')
  const highestStable = releases.find(entry => !entry.prerelease)?.version
  const latestStable = stableTag && (!highestStable || comparePluginVersions(stableTag, highestStable) >= 0)
    ? stableTag
    : highestStable

  const betaTag = normalizePluginVersion(
    npmDoc?.['dist-tags']?.beta
    ?? npmDoc?.['dist-tags']?.next
    ?? mirrorDoc?.['dist-tags']?.beta
    ?? mirrorDoc?.['dist-tags']?.next
    ?? '',
  )
  const highestBeta = releases.find(entry => entry.prerelease)?.version
  const latestBeta = betaTag && isPrereleaseVersion(betaTag) && (!highestBeta || comparePluginVersions(betaTag, highestBeta) >= 0)
    ? betaTag
    : highestBeta

  // Build mirror sync status map for discovered releases if npmmirror answered.
  const mirrorSynced = mirrorDoc !== undefined
    ? Object.fromEntries(releases.map(entry => [entry.version, mirrorVersions.has(entry.version)]))
    : undefined

  // Fire-and-forget npmmirror upstream sync if official npm already has a newer latest/beta not yet on npmmirror.
  if (options?.triggerMirrorSync !== false && npmDoc && mirrorDoc) {
    const needsSync = [latestStable, latestBeta].some(ver => ver !== undefined && !mirrorVersions.has(ver))
    if (needsSync) {
      void fetcher(NPMMIRROR_SYNC_URL, {
        method: 'PUT',
        signal: AbortSignal.timeout(Math.min(timeoutMs, 5_000)),
        cache: 'no-store',
      }).catch(() => undefined)
    }
  }

  return pluginReleaseCatalogSchema.parse({
    ...(latestStable ? { latestStable } : {}),
    ...(latestBeta ? { latestBeta } : {}),
    releases,
    ...(mirrorSynced ? { mirrorSynced } : {}),
  })
}
