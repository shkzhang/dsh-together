import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveCliAsset, type CliPlatform } from '../src/cli-assets.ts'
import { CliInstaller, validateCliArchive } from '../src/cli-install.ts'

const signal = new AbortController().signal
const digest = Buffer.alloc(64, 0xdc)
const integrity = `sha512-${digest.toString('base64')}`
const win = { platform: 'win32', arch: 'x64', musl: false } as const
const mac = { platform: 'darwin', arch: 'arm64', musl: false } as const

function npmFixture(root: string, name: string, version: string, variant: string, payload?: Buffer): typeof fetch {
  const base = 'https://registry.npmjs.org'
  const url = `${base}/${name}/-/${name.split('/').at(-1)}-${variant}.tgz`
  return async request => {
    const input = String(request)
    if (input === `${base}/${encodeURIComponent(root)}/latest`) return Response.json({ name: root, version })
    if (input === `${base}/${encodeURIComponent(name)}/${variant}`) {
      return Response.json({ name, version: variant, dist: { tarball: url,
        integrity: payload === undefined ? integrity : `sha512-${createHash('sha512').update(payload).digest('base64')}` } })
    }
    if (input === url && payload !== undefined) return new Response(Uint8Array.from(payload))
    return new Response(null, { status: 404 })
  }
}

describe('official CLI distributions', () => {
  it.each([
    ['codex', '@openai/codex', '@openai/codex', '1.2.3-win32-x64', 'package/vendor/x86_64-pc-windows-msvc/bin/codex.exe'],
    ['copilot', '@github/copilot', '@github/copilot-win32-x64', '1.2.3', 'package/copilot.exe'],
    ['opencode', '@opencode/cli', '@opencode/cli-windows-x64-baseline', '1.2.3', 'package/bin/opencode.exe'],
    ['grok', '@xai-official/grok', '@xai-official/grok-win32-x64', '1.2.3', 'package/bin/grok.exe.br'],
  ] as const)('pins the published Windows %s native package and SHA-512', async (id, root, name, variant, executable) => {
    expect(await resolveCliAsset(id, win, signal, npmFixture(root, name, '1.2.3', variant))).toMatchObject({
      version: '1.2.3', sha512: digest.toString('hex'), entries: expect.arrayContaining([executable]),
    })
  })

  it('takes only the Cursor build identifier, not executable script content', async () => {
    const macScript = 'DOWNLOAD_URL="https://downloads.cursor.com/lab/2026.11.22-e9042b2/${OS}/${ARCH}/agent-cli-package.tar.gz"'
    const winScript = "$downloadUrl = 'https://downloads.cursor.com/lab/2026.11.22-e9042b2/'"
    expect(await resolveCliAsset('cursor', mac, signal, async () => new Response(macScript)))
      .toMatchObject({ version: '2026.11.22-e9042b2', url: 'https://downloads.cursor.com/lab/2026.11.22-e9042b2/darwin/arm64/agent-cli-package.tar.gz' })
    expect(await resolveCliAsset('cursor', win, signal, async request => {
      expect(String(request)).toBe('https://cursor.com/install?win32=true')
      return new Response(winScript)
    })).toMatchObject({ url: 'https://downloads.cursor.com/lab/2026.11.22-e9042b2/windows/x64/agent-cli-package.zip', entries: ['cursor-agent.cmd', 'agent.cmd'] })
    await expect(resolveCliAsset('cursor', win, signal, async () =>
      new Response(winScript.replace('downloads.cursor.com', 'example.invalid')))).rejects.toThrow('build not found')
  })

  it.each([
    [win, 'windows_amd64', 'windows-x64/cli_windows_x64.exe', 'executable'],
    [mac, 'darwin_arm64', 'darwin-arm/cli_mac_arm64.tar.gz', 'archive'],
    [{ ...win, arch: 'arm64' }, 'windows_arm64', 'windows-arm/cli_windows_arm64.exe', 'executable'],
    [{ platform: 'linux', arch: 'arm64', musl: true }, 'linux_arm64_musl', 'linux-arm-musl/cli_linux_arm64_musl.tar.gz', 'archive'],
  ] as const)('validates the Antigravity platform, version and digest', async (platform, label, path, format) => {
    const manifest = { version: '1.5.20', sha512: digest.toString('hex'),
      url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-12345678/${path}` }
    const asset = await resolveCliAsset('antigravity', platform, signal, async request => {
      expect(String(request)).toMatch(new RegExp(`/manifests/${label}\\.json$`, 'u'))
      return Response.json(manifest)
    })
    expect(asset).toMatchObject({ ...manifest, format })
    await expect(resolveCliAsset('antigravity', platform, signal, async () => Response.json({
      ...manifest, url: manifest.url.replace('antigravity-public', 'untrusted-bucket'),
    }))).rejects.toThrow('Unexpected Antigravity artifact')
  })

  it('rejects archive traversal, links, special files and hidden multiline entries', () => {
    expect(validateCliArchive('./\n./package/\n./package/file\n', 'drwx\ndrwx\n-rwx\n')).toEqual(['', 'package', 'package/file'])
    for (const name of ['/absolute', 'package/../../escape', 'package\\..\\escape', 'C:/escape', 'file\nother']) {
      expect(() => validateCliArchive(`${name}\n`, '-rwx\n')).toThrow('Unsupported CLI archive')
    }
    for (const type of ['l', 'h', 'p', 'c']) {
      expect(() => validateCliArchive('package/file\n', `${type}rwx\n`)).toThrow('Unsupported CLI archive')
    }
  })
})

it.skipIf(!['darwin', 'linux'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch) || process.getuid?.() === 0)(
  'selects only a confirmed, verified candidate and retains the original on failures', async () => {
    const root = await mkdtemp(join(tmpdir(), 'together-cli-test-'))
    try {
      const pack = join(root, 'package')
      const filename = join(pack, 'copilot')
      const tgz = join(root, 'artifact.tgz')
      await mkdir(pack)
      await writeFile(filename, 'fixture binary', { mode: 0o700 })
      execFileSync('/usr/bin/tar', ['-czf', tgz, '-C', root, 'package'])
      const file = await readFile(tgz)
      const host: CliPlatform = { platform: process.platform === 'linux' ? 'linux' : 'darwin', arch: process.arch === 'x64' ? 'x64' : 'arm64', musl: false }
      const name = `@github/copilot-${host.platform}-${host.arch}`
      let version = '1.2.3'
      let verified = true
      let damaged = false
      let allow = true
      let calls = 0
      const installer = new CliInstaller({ root: join(root, 'versions'), timeoutMs: 10_000, allowed: () => allow,
        fetcher: async (request, init) => damaged && String(request).endsWith('.tgz') ? new Response('corrupt')
          : npmFixture('@github/copilot', name, version, version, file)(request, init),
        async verify(id, path, expected) {
          calls++
          expect(id).toBe('copilot')
          expect(await readFile(path, 'utf8')).toBe('fixture binary')
          expect(expected).toBe(version)
          return verified ? 'ready' : 'protocol-failed'
        },
      })
      const plan = async () => {
        const p = await installer.plan('copilot')
        if (p.kind !== 'install') throw new Error('expected an install plan')
        return p
      }
      const first = await plan()
      expect(await installer.install('grok', first.ticket)).toEqual({ status: 'expired' })
      expect(await installer.selected('copilot')).toBeUndefined()
      const pending = installer.install('copilot', first.ticket)
      expect(await installer.install('copilot', first.ticket)).toEqual({ status: 'busy' })
      expect(await pending).toEqual({ status: 'ready', version })
      const selected = await installer.selected('copilot')
      expect(selected).toMatch(/candidate-/u)
      expect(await installer.install('copilot', first.ticket)).toEqual({ status: 'expired' })
      version = '1.2.4'
      verified = false
      expect(await installer.install('copilot', (await plan()).ticket)).toEqual({ status: 'protocol-failed', version })
      expect(await installer.selected('copilot')).toBe(selected)
      damaged = true
      expect(await installer.install('copilot', (await plan()).ticket)).toEqual({ status: 'install-failed', version })
      expect(calls).toBe(2)
      const last = await plan()
      allow = false
      expect(await installer.install('copilot', last.ticket)).toEqual({ status: 'expired' })
      expect(await installer.selected('copilot')).toBe(selected)
      installer.dispose()
    } finally { await rm(root, { recursive: true, force: true }) }
  },
)
