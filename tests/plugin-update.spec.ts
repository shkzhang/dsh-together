import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkPluginUpdate, cleanReleaseNotes, fetchPluginReleaseCatalog, parseReadmeReleases } from '../src/plugin-update.ts'
import {
  comparePluginVersions,
  pluginReleaseSchema,
  pluginUpdateState,
  summarizeChangelogBetween,
  type PluginReleaseEntry,
} from '../src/plugin-update-contract.ts'

afterEach(() => { vi.restoreAllMocks() })

describe('Together release lookup', () => {
  it('queries the fixed public repository with the configured deadline', async () => {
    const controller = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      tag_name: 'v0.1.10', draft: false, prerelease: false, html_url: 'https://untrusted.example',
    })))
    expect(await checkPluginUpdate(4321, fetcher)).toEqual({ tag: 'v0.1.10' })
    expect(timeout).toHaveBeenCalledWith(4321)
    expect(fetcher).toHaveBeenCalledWith('https://api.github.com/repos/shkzhang/dsh-together/releases/latest', {
      signal: controller.signal, redirect: 'error', cache: 'no-store',
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-harness-together' },
    })
  })

  it.each([403, 404, 429, 503])('rejects HTTP %s instead of reporting no update', async status => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status }))
    await expect(checkPluginUpdate(1000, fetcher)).rejects.toThrow(`HTTP ${status}`)
  })

  it.each([
    {}, { tag_name: 'v1.0.0', draft: true, prerelease: false },
    { tag_name: 'v1.0.0-beta.1', draft: false, prerelease: true },
    { tag_name: 'https://untrusted.example', draft: false, prerelease: false },
    { tag_name: 'v01.2.3', draft: false, prerelease: false },
  ])('rejects malformed or non-stable release metadata %j', async body => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body)))
    await expect(checkPluginUpdate(1000, fetcher)).rejects.toThrow()
  })

  it('propagates network failures', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('offline'))
    await expect(checkPluginUpdate(1000, fetcher)).rejects.toThrow('offline')
  })

  it('keeps the deadline active while the response body is pending', async () => {
    const controller = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream({
      start(stream) {
        controller.signal.addEventListener('abort', () => { stream.error(controller.signal.reason) }, { once: true })
      },
    })))
    const checked = checkPluginUpdate(1000, fetcher)
    const rejection = expect(checked).rejects.toThrow('deadline')
    controller.abort(new Error('deadline'))
    await rejection
  })
})

describe('stable release comparison', () => {
  it.each([
    ['0.1.9', '0.1.10', 'available'], ['0.1.6', '0.2.0', 'available'],
    ['0.1.6', '1.0.0', 'available'], ['0.1.6', '0.1.6', 'current'],
    ['0.1.6', 'v0.1.6', 'current'], ['0.1.10', '0.1.9', 'ahead'],
    ['1.0.0', '0.99.99', 'ahead'],
  ])('compares %s with %s as %s', (current, latest, state) => {
    expect(pluginUpdateState(current, latest)).toBe(state)
  })

  it.each(['1.2', '1.2.3-rc.1', '1.2.3/path', '1.2.9007199254740992', '01.2.3'])('rejects invalid tag %s', tag => {
    expect(pluginReleaseSchema.safeParse({ tag }).success).toBe(false)
  })
})

describe('semver prerelease comparison & relative changelog', () => {
  it('orders beta and stable versions per SemVer 2.0.0', () => {
    expect(comparePluginVersions('0.1.26', '0.1.27-beta.1')).toBe(-1)
    expect(comparePluginVersions('0.1.27-beta.1', '0.1.27-beta.2')).toBe(-1)
    expect(comparePluginVersions('0.1.27-beta.2', '0.1.27-beta.10')).toBe(-1)
    expect(comparePluginVersions('0.1.27-beta.10', '0.1.27')).toBe(-1)
    expect(comparePluginVersions('0.1.27', '0.1.27-beta.1')).toBe(1)
    expect(pluginUpdateState('0.1.27-beta.1', '0.1.27')).toBe('available')
  })

  it('summarizes upgrade, downgrade, and current version changelogs', () => {
    const releases: PluginReleaseEntry[] = [
      { version: '0.1.27-beta.1', tag: 'v0.1.27-beta.1', prerelease: true, summary: 'Beta preview', source: 'github' },
      { version: '0.1.26', tag: 'v0.1.26', prerelease: false, summary: 'Fix Windows job tool', source: 'github' },
      { version: '0.1.25', tag: 'v0.1.25', prerelease: false, summary: 'Add Style Plus', source: 'github' },
      { version: '0.1.24', tag: 'v0.1.24', prerelease: false, summary: 'Initial Orbit', source: 'github' },
    ]

    const up = summarizeChangelogBetween('0.1.24', '0.1.26', releases)
    expect(up.direction).toBe('upgrade')
    expect(up.entries.map(e => e.version)).toEqual(['0.1.26', '0.1.25'])

    const down = summarizeChangelogBetween('0.1.26', '0.1.24', releases)
    expect(down.direction).toBe('downgrade')
    expect(down.entries.map(e => e.version)).toEqual(['0.1.26', '0.1.25'])

    const betaUp = summarizeChangelogBetween('0.1.25', '0.1.27-beta.1', releases)
    expect(betaUp.direction).toBe('upgrade')
    expect(betaUp.entries.map(e => e.version)).toEqual(['0.1.27-beta.1', '0.1.26'])

    const same = summarizeChangelogBetween('0.1.26', '0.1.26', releases)
    expect(same.direction).toBe('same')
    expect(same.entries.map(e => e.version)).toEqual(['0.1.26'])
  })

  it('cleans GitHub release notes and parses README release sections', () => {
    expect(cleanReleaseNotes('## What\'s Changed\n- Fast update\n\n## Installation\n```bash\nnpm i foo\n```\n**Full Changelog**: https://example.com')).toBe('- Fast update')
    const parsed = parseReadmeReleases(
      '<details><summary>2026-12-23 · v0.1.26 · 修复后台任务</summary><ul><li>修复 Windows 后台任务</li></ul></details>\n'
      + '<details><summary>2026-12-20 · v0.1.25 · 新增外观风格</summary><p>支持磨砂玻璃主题</p></details>',
    )
    expect(parsed.get('0.1.26')).toEqual({
      publishedAt: '2026-12-23T00:00:00.000Z',
      summary: '修复后台任务\n- 修复 Windows 后台任务',
    })
    expect(parsed.get('0.1.25')?.summary).toContain('新增外观风格')
  })

  it('aggregates GitHub, npm, npmmirror, and local README notes while triggering mirror sync when lagging', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'together-catalog-'))
    try {
      await writeFile(join(dir, 'README.md'), '<details><summary>2026-12-20 · v0.1.25 · 本地中文说明</summary></details>\n')
      await writeFile(join(dir, 'README.en.md'), '<details><summary>2026-12-20 · v0.1.25 · Local English notes</summary></details>\n')

      const fetcher = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input)
        if (url.includes('api.github.com')) {
          return new Response(JSON.stringify([
            { tag_name: 'v0.1.27-beta.1', prerelease: true, draft: false, published_at: '2026-12-24T01:00:00Z', body: '- Beta modal' },
            { tag_name: 'v0.1.26', prerelease: false, draft: false, published_at: '2026-12-23T01:00:00Z', body: '- Faster self-update' },
          ]))
        }
        if (url.includes('registry.npmjs.org')) {
          return new Response(JSON.stringify({
            'dist-tags': { latest: '0.1.26', beta: '0.1.27-beta.1' },
            versions: { '0.1.25': {}, '0.1.26': {}, '0.1.27-beta.1': {} },
            time: { '0.1.25': '2026-12-20T00:00:00Z', '0.1.26': '2026-12-23T01:00:00Z', '0.1.27-beta.1': '2026-12-24T01:00:00Z' },
          }))
        }
        if (url.includes('registry.npmmirror.com') && init?.method === 'PUT') {
          return new Response('{}', { status: 201 })
        }
        if (url.includes('registry.npmmirror.com')) {
          return new Response(JSON.stringify({
            'dist-tags': { latest: '0.1.25' },
            versions: { '0.1.25': {} },
            time: { '0.1.25': '2026-12-20T00:00:00Z' },
          }))
        }
        throw new Error(`unexpected url ${url}`)
      })

      const catalog = await fetchPluginReleaseCatalog(5000, fetcher, { packageRoot: dir, triggerMirrorSync: true })
      expect(catalog.latestStable).toBe('0.1.26')
      expect(catalog.latestBeta).toBe('0.1.27-beta.1')
      expect(catalog.mirrorSynced).toEqual({
        '0.1.27-beta.1': false,
        '0.1.26': false,
        '0.1.25': true,
      })
      const v25 = catalog.releases.find(r => r.version === '0.1.25')
      expect(v25?.summary).toBe('本地中文说明')
      expect(v25?.summaryEn).toBe('Local English notes')
      // Triggered non-blocking npmmirror sync PUT because official npm had 0.1.26 ahead of mirror's 0.1.25
      expect(fetcher.mock.calls.some(([u, init]) => String(u).includes('/sync') && init?.method === 'PUT')).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('degrades gracefully when GitHub fails and npm still responds', async () => {
    const fetcher = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url.includes('api.github.com')) return new Response('{}', { status: 403 })
      if (url.includes('registry.npmjs.org')) {
        return new Response(JSON.stringify({
          'dist-tags': { latest: '0.1.26' },
          versions: { '0.1.26': {} },
        }))
      }
      return new Response('{}', { status: 503 })
    })
    const catalog = await fetchPluginReleaseCatalog(5000, fetcher, { triggerMirrorSync: false })
    expect(catalog.latestStable).toBe('0.1.26')
    expect(catalog.releases.map(r => r.version)).toEqual(['0.1.26'])
  })
})
