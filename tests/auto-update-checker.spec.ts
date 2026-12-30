import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createSuiteUpdateChecker,
  extractPackumentVersions,
  selectSuiteUpdateCandidate,
  type CachedVersionRecord,
} from '../src/auto-update-checker.ts'
import { AUTO_UPDATE_MIN_RELEASE_AGE_MS, PLUGIN_PACKAGE_NAME } from '../src/plugin-update-contract.ts'

const HOUR_MS = 60 * 60 * 1000
const BASE_NOW = Date.parse('2026-12-30T12:00:00.000Z')

function isoHoursAgo(hoursAgo: number, nowMs: number = BASE_NOW): string {
  return new Date(nowMs - hoursAgo * HOUR_MS).toISOString()
}

function makePackument(versions: Record<string, { publishedAt: string; deprecated?: string; bundle?: boolean }>) {
  const versionEntries: Record<string, unknown> = {}
  const time: Record<string, string> = {}
  for (const [ver, meta] of Object.entries(versions)) {
    versionEntries[ver] = {
      version: ver,
      ...(meta.bundle === false ? {} : { dsh: { bundle: { patch: './cordis.patch.yml' } } }),
      ...(meta.deprecated ? { deprecated: meta.deprecated } : {}),
    }
    time[ver] = meta.publishedAt
  }
  return { versions: versionEntries, time }
}

describe('selectSuiteUpdateCandidate (Strategy A + 24h cooldown)', () => {
  const versions: CachedVersionRecord[] = [
    { version: '0.4.6', prerelease: false, publishedAt: isoHoursAgo(2), hasBundle: true },
    { version: '0.4.5', prerelease: false, publishedAt: isoHoursAgo(30), hasBundle: true },
    { version: '0.4.4', prerelease: false, publishedAt: isoHoursAgo(72), hasBundle: true },
  ]

  it('auto mode picks highest compatible version published >= 24h ago and records newer <24h as heldBack', () => {
    const res = selectSuiteUpdateCandidate({
      id: 'dsh-remote-ssh',
      installedVersion: '0.4.4',
      versions,
      mode: 'auto',
      nowMs: BASE_NOW,
    })
    expect(res.targetVersion).toBe('0.4.5')
    expect(res.heldBackVersion).toBe('0.4.6')
    expect(res.withinReleaseAgeCooldown).toBeUndefined()
  })

  it('auto mode emits no target when the only newer version is <24h old', () => {
    const res = selectSuiteUpdateCandidate({
      id: 'dsh-remote-ssh',
      installedVersion: '0.4.5',
      versions,
      mode: 'auto',
      nowMs: BASE_NOW,
    })
    expect(res.targetVersion).toBeUndefined()
    expect(res.heldBackVersion).toBe('0.4.6')
  })

  it('manual mode recognizes <24h releases immediately and flags withinReleaseAgeCooldown', () => {
    const res = selectSuiteUpdateCandidate({
      id: 'dsh-remote-ssh',
      installedVersion: '0.4.5',
      versions,
      mode: 'manual',
      nowMs: BASE_NOW,
    })
    expect(res.targetVersion).toBe('0.4.6')
    expect(res.withinReleaseAgeCooldown).toBe(true)
    expect(res.heldBackVersion).toBeUndefined()
  })

  it('respects tightly coupled extension maxExclusiveVersion upper bound', () => {
    const orbitVersions: CachedVersionRecord[] = [
      { version: '0.3.1', prerelease: false, publishedAt: isoHoursAgo(48), hasBundle: true },
      { version: '0.2.5', prerelease: false, publishedAt: isoHoursAgo(36), hasBundle: true },
      { version: '0.2.1', prerelease: false, publishedAt: isoHoursAgo(96), hasBundle: true },
    ]
    const res = selectSuiteUpdateCandidate({
      id: 'dsh-orbit',
      installedVersion: '0.2.1',
      versions: orbitVersions,
      mode: 'auto',
      nowMs: BASE_NOW,
    })
    expect(res.targetVersion).toBe('0.2.5')
    expect(res.blockedByTogetherVersion).toBe('0.3.1')
  })

  it('supports prerelease channel only for together when includeBeta is true', () => {
    const togetherVersions: CachedVersionRecord[] = [
      { version: '0.1.29-beta.15', prerelease: true, publishedAt: isoHoursAgo(30), hasBundle: true },
      { version: '0.1.28', prerelease: false, publishedAt: isoHoursAgo(48), hasBundle: true },
    ]
    const stableOnly = selectSuiteUpdateCandidate({
      id: 'together',
      installedVersion: '0.1.28',
      versions: togetherVersions,
      mode: 'auto',
      includeBeta: false,
      nowMs: BASE_NOW,
    })
    expect(stableOnly.targetVersion).toBeUndefined()

    const withBeta = selectSuiteUpdateCandidate({
      id: 'together',
      installedVersion: '0.1.28',
      versions: togetherVersions,
      mode: 'auto',
      includeBeta: true,
      nowMs: BASE_NOW,
    })
    expect(withBeta.targetVersion).toBe('0.1.29-beta.15')
    expect(withBeta.targetPrerelease).toBe(true)
  })
})

describe('createSuiteUpdateChecker (ETag 304 + disk cache + 24h rollover)', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('re-evaluates cached publish timestamps on HTTP 304 when a release crosses the 24h threshold', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'together-auto-update-'))
    tempDirs.push(dir)
    const cachePath = join(dir, 'update-check-cache.json')

    let currentNow = BASE_NOW
    const packument = makePackument({
      '0.4.5': { publishedAt: isoHoursAgo(48, BASE_NOW) },
      '0.4.6': { publishedAt: isoHoursAgo(2, BASE_NOW) },
    })

    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      if (headers.get('if-none-match') === 'W/"etag-v1"') {
        return new Response(null, { status: 304, headers: { etag: 'W/"etag-v1"' } })
      }
      return new Response(JSON.stringify(packument), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: 'W/"etag-v1"' },
      })
    }) as unknown as typeof fetch

    const checker1 = createSuiteUpdateChecker({
      cachePath,
      fetcher,
      now: () => currentNow,
    })

    // First auto check: 0.4.6 is only 2h old -> held back, no targetVersion.
    const first = await checker1.check({
      mode: 'auto',
      packages: [{ id: 'dsh-remote-ssh', packageName: '@harness-together/remote-ssh', installedVersion: '0.4.5' }],
    })
    expect(first.minReleaseAgeMs).toBe(AUTO_UPDATE_MIN_RELEASE_AGE_MS)
    expect(first.items[0]?.targetVersion).toBeUndefined()
    expect(first.items[0]?.heldBackVersion).toBe('0.4.6')
    expect(first.items[0]?.cacheStatus).toBe('fresh')

    // Simulate restart 23 hours later (0.4.6 is now 25h old) -> new checker reads disk cache, sends If-None-Match -> 304.
    currentNow = BASE_NOW + 23 * HOUR_MS
    const checker2 = createSuiteUpdateChecker({
      cachePath,
      fetcher,
      now: () => currentNow,
    })
    const second = await checker2.check({
      mode: 'auto',
      packages: [{ id: 'dsh-remote-ssh', packageName: '@harness-together/remote-ssh', installedVersion: '0.4.5' }],
    })
    expect(second.items[0]?.cacheStatus).toBe('not-modified')
    expect(second.items[0]?.targetVersion).toBe('0.4.6')
    expect(second.items[0]?.heldBackVersion).toBeUndefined()
  })

  it('rejects packages outside the suite allowlist without issuing network calls', async () => {
    const fetcher = vi.fn() as unknown as typeof fetch
    const checker = createSuiteUpdateChecker({ fetcher, now: () => BASE_NOW })
    const res = await checker.check({
      mode: 'auto',
      packages: [{ id: 'evil', packageName: 'left-pad', installedVersion: '1.0.0' }],
    })
    expect(fetcher).not.toHaveBeenCalled()
    expect(res.items[0]?.cacheStatus).toBe('error')
    expect(res.items[0]?.error).toContain('allowlist')
  })

  it('extracts valid bundle metadata and ignores deprecated versions', () => {
    const extracted = extractPackumentVersions(makePackument({
      '0.1.29': { publishedAt: isoHoursAgo(30), deprecated: 'broken' },
      '0.1.28': { publishedAt: isoHoursAgo(48) },
      '0.1.27': { publishedAt: isoHoursAgo(72), bundle: false },
    }))
    expect(extracted.find(v => v.version === '0.1.29')?.deprecated).toBe(true)
    expect(extracted.find(v => v.version === '0.1.28')?.hasBundle).toBe(true)
    expect(extracted.find(v => v.version === '0.1.27')?.hasBundle).toBe(false)

    const selected = selectSuiteUpdateCandidate({
      id: 'together',
      installedVersion: '0.1.26',
      versions: extracted,
      mode: 'auto',
      nowMs: BASE_NOW,
    })
    expect(selected.targetVersion).toBe('0.1.28')
    expect(PLUGIN_PACKAGE_NAME).toBe('dsh-harness-together')
  })
})
