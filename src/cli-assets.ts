/** Resolve immutable CLI artifacts from the publishers' official channels. */
import { z } from 'zod'
import type { CliHarnessId } from './cli-install-contract.ts'

export const cliChannels = {
  codex: { url: 'https://developers.openai.com/codex/cli/', name: 'npm · @openai/codex', npm: '@openai/codex' },
  copilot: { url: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/install-copilot-cli', name: 'npm · @github/copilot', npm: '@github/copilot' },
  opencode: { url: 'https://opencode.ai/docs/cli/', name: 'npm · @opencode/cli', npm: '@opencode/cli' },
  grok: { url: 'https://docs.x.ai/developers/build/agent-tools/grok-cli', name: 'npm · @xai-official/grok', npm: '@xai-official/grok' },
  antigravity: { url: 'https://antigravity.google/docs/cli', name: 'Google · Antigravity' },
  cursor: { url: 'https://cursor.com/docs/cli/installation', name: 'Cursor · Official CLI' },
} as const satisfies Record<CliHarnessId, { url: string; name: string; npm?: string }>

const registry = 'https://registry.npmjs.org'
const google = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app'
const semver = z.string().regex(/^\d+\.\d+\.\d+$/u)
const cursorBuild = '([0-9]{4}\\.[0-9]{1,2}\\.[0-9]{1,2}(?:-[0-9]{2}-[0-9]{2}-[0-9]{2})?-[0-9a-f]{7,40})'

export interface CliPlatform {
  readonly platform: 'win32' | 'darwin' | 'linux'
  readonly arch: 'arm64' | 'x64'
  readonly musl: boolean
}

export interface CliAsset {
  readonly url: string
  readonly version: string
  readonly sha512?: string
  readonly format: 'archive' | 'executable'
  /** Exact archive paths, or a filename one level under the Cursor package directory. */
  readonly entries: readonly string[]
  readonly cursorPackage?: true
}

/** Read at most one small official manifest or installer text, without following redirects. */
async function officialText(url: string, signal: AbortSignal, fetcher: typeof fetch): Promise<string> {
  const response = await fetcher(url, { signal, redirect: 'error' })
  if (!response.ok || response.body === null) throw new Error('CLI release metadata unavailable')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      bytes += next.value.byteLength
      if (bytes > 256 * 1024) throw new Error('CLI release metadata too large')
      chunks.push(next.value)
    }
  } finally { await reader.cancel().catch(() => undefined) }
  return Buffer.concat(chunks).toString('utf8')
}

function npmNative(id: CliHarnessId, version: string, { platform, arch, musl }: CliPlatform) {
  const suffix = platform === 'win32' ? '.exe' : ''
  const tag = `${platform}-${arch}`
  switch (id) {
    case 'codex': {
      const cpu = arch === 'arm64' ? 'aarch64' : 'x86_64'
      const target = platform === 'darwin' ? 'apple-darwin' : platform === 'linux' ? 'unknown-linux-musl' : 'pc-windows-msvc'
      return { name: '@openai/codex', version: `${version}-${tag}`, entries: [`vendor/${cpu}-${target}/bin/codex${suffix}`] }
    }
    case 'copilot':
      return { name: `@github/copilot-${musl ? 'linuxmusl' : platform}-${arch}`, version, entries: [`copilot${suffix}`] }
    case 'opencode':
      return { name: `@opencode/cli-${platform === 'win32' ? 'windows' : platform}-${arch}${arch === 'x64' ? '-baseline' : ''}${musl ? '-musl' : ''}`, version,
        entries: platform === 'win32' ? ['bin/opencode.exe'] : ['bin/opencode', 'bin/opencode.exe'] }
    case 'grok':
      return { name: `@xai-official/grok-${tag}`, version, entries: [`bin/grok${suffix}`, `bin/grok${suffix}.br`, `grok${suffix}`] }
    default: throw new Error('No npm channel for this CLI')
  }
}

/**
 * @param id - Allowlisted CLI.
 * @param host - Operating system, CPU and libc of the DSH Host.
 * @param signal - Deadline for the release metadata lookup.
 * @param fetcher - HTTPS transport.
 * @returns The exact offered build, or no artifact on an unsupported platform.
 */
export async function resolveCliAsset(id: CliHarnessId, host: CliPlatform, signal: AbortSignal, fetcher = fetch): Promise<CliAsset | undefined> {
  const { platform, arch, musl } = host
  const channel = cliChannels[id]
  const read = (url: string) => officialText(url, signal, fetcher)
  if ('npm' in channel) {
    if (id === 'grok' && musl) return
    const meta = z.object({ name: z.literal(channel.npm), version: semver })
      .parse(JSON.parse(await read(`${registry}/${encodeURIComponent(channel.npm)}/latest`)))
    const native = npmNative(id, meta.version, host)
    const manifest = z.object({ name: z.literal(native.name), version: z.literal(native.version),
      dist: z.object({ tarball: z.string(), integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/u) }),
    }).parse(JSON.parse(await read(`${registry}/${encodeURIComponent(native.name)}/${native.version}`)))
    const basename = native.name.split('/').at(-1)
    const url = `${registry}/${native.name}/-/${basename}-${native.version}.tgz`
    if (manifest.dist.tarball !== url) throw new Error('Unexpected npm tarball URL')
    return { url, version: meta.version, sha512: Buffer.from(manifest.dist.integrity.slice(7), 'base64').toString('hex'),
      format: 'archive', entries: native.entries.map(entry => `package/${entry}`) }
  }
  if (id === 'antigravity') {
    const windows = platform === 'win32'
    const key = `${windows ? 'windows' : platform}_${arch === 'x64' ? 'amd64' : arch}${musl ? '_musl' : ''}`
    const manifest = z.object({ version: semver, url: z.url(), sha512: z.string().regex(/^[\da-f]{128}$/iu) })
      .parse(JSON.parse(await read(`${google}/manifests/${key}.json`)))
    const url = new URL(manifest.url)
    const path = url.pathname.split('/')
    const expectedPlatform = `${windows ? 'windows' : platform}-${arch === 'x64' ? 'x64' : 'arm'}${musl ? '-musl' : ''}`
    if (url.origin !== 'https://storage.googleapis.com' || url.username || url.password || url.search || url.hash
      || path.length !== 6 || path[1] !== 'antigravity-public' || path[2] !== 'antigravity-cli'
      || path[3]?.split('-', 1)[0] !== manifest.version || !path[3]?.match(/^\d+\.\d+\.\d+-\d+$/u)
      || path[4] !== expectedPlatform
      || !/^cli_[a-z0-9_]+\.(?:exe|tar\.gz)$/u.test(path[5] ?? '')
      || windows !== url.pathname.endsWith('.exe')) throw new Error('Unexpected Antigravity artifact URL')
    return { url: url.href, version: manifest.version, sha512: manifest.sha512.toLowerCase(),
      format: windows ? 'executable' : 'archive', entries: windows ? ['agy.exe'] : ['antigravity'] }
  }
  if (musl) return
  const windows = platform === 'win32'
  const script = await read(`https://cursor.com/install${windows ? '?win32=true' : ''}`)
  // Read a data value from the publisher's installer. Never execute the installer itself.
  const pattern = windows
    ? new RegExp(`^\\$downloadUrl = 'https://downloads\\.cursor\\.com/lab/${cursorBuild}/'\\r?$`, 'mu')
    : new RegExp(`^DOWNLOAD_URL="https://downloads\\.cursor\\.com/lab/${cursorBuild}/\\$\\{OS\\}/\\$\\{ARCH\\}/agent-cli-package\\.tar\\.gz"\\r?$`, 'mu')
  const version = pattern.exec(script)?.[1]
  if (version === undefined) throw new Error('Cursor release build not found')
  return { version, url: `https://downloads.cursor.com/lab/${version}/${windows ? 'windows' : platform}/${arch}/agent-cli-package.${windows ? 'zip' : 'tar.gz'}`,
    format: 'archive', entries: windows ? ['cursor-agent.cmd', 'agent.cmd'] : ['cursor-agent'], cursorPackage: true }
}
