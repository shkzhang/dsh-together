/** Stage official releases and select only a verified executable for future turns. */
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, sep } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { createBrotliDecompress } from 'node:zlib'
import { z } from 'zod'
import { cliChannels, resolveCliAsset, type CliAsset, type CliPlatform } from './cli-assets.ts'
import type { CliHarnessId, CliInstallPlan, CliInstallResult } from './cli-install-contract.ts'
import { runtimePathExists } from './runtime-paths.ts'

const exec = promisify(execFile)
const TICKET_LIFETIME_MS = 5 * 60_000
const METADATA_TIMEOUT_MS = 15_000
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024

function localPlatform(): CliPlatform | undefined {
  const { platform, arch } = process
  if ((platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') || (arch !== 'arm64' && arch !== 'x64')) return
  // Avoid walking the full diagnostic report (which can also contain environment variables).
  const report = platform === 'linux' ? process.report.getReport() : undefined
  const header = z.object({ header: z.object({ glibcVersionRuntime: z.string().optional() }) }).safeParse(report)
  return { platform, arch, musl: header.success && header.data.header.glibcVersionRuntime === undefined }
}

async function systemTar(): Promise<string | undefined> {
  const system = process.env.SystemRoot ?? process.env.WINDIR
  const executables = process.platform !== 'win32' ? ['/usr/bin/tar', '/bin/tar']
    : system !== undefined && /^[a-z]:[\\/]/iu.test(system)
      ? ['Sysnative', 'System32'].map(dir => join(system, dir, 'tar.exe')) : []
  for (const path of executables) {
    if (await stat(path).then(file => file.isFile(), () => false)) return path
  }
}

async function download(asset: CliAsset, destination: string, signal: AbortSignal, fetcher: typeof fetch): Promise<void> {
  const response = await fetcher(asset.url, { signal, redirect: 'error' })
  if (!response.ok || response.body === null) throw new Error('Artifact download failed')
  const hash = createHash('sha512')
  let size = 0
  await pipeline(response.body, new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.byteLength
      if (size > MAX_DOWNLOAD_BYTES) { done(new Error('CLI artifact exceeds the download limit')); return }
      hash.update(chunk)
      done(null, chunk)
    },
  }), createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal })
  if (asset.sha512 !== undefined && hash.digest('hex') !== asset.sha512) throw new Error('CLI artifact digest mismatch')
}

function boundedArtifact(maxBytes: number): Transform {
  let size = 0
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length
      if (size > maxBytes) done(new Error('CLI artifact exceeds the size limit'))
      else done(null, chunk)
    },
  })
}

function safeMember(path: string): boolean {
  return path !== '' && !/[\\:\u0000-\u001f\u007f]/u.test(path)
    && path.split('/').every(part => part !== '' && part !== '..' && part !== '.'
      && (process.platform !== 'win32' || (!/[<>*?"|]|[. ]$/u.test(part)
        && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part))))
}

/** Refuse links, special entries and paths that could extract outside staging. */
export function validateCliArchive(list: string, verbose: string): string[] {
  const split = (text: string) => text.replace(/\r?\n$/u, '').split(/\r?\n/u)
  const files = split(list).map(path => path.replace(/^\.\//u, '').replace(/\/$/u, ''))
  const details = split(verbose)
  if (files.length !== details.length || details.some(line => !/^[-d]/u.test(line))
    || files.some((name, index) => name === '' ? !details[index]?.startsWith('d') : !safeMember(name))) {
    throw new Error('Unsupported CLI archive entries')
  }
  return files
}

async function stage(id: CliHarnessId, asset: CliAsset, dir: string, tar: string | undefined, signal: AbortSignal, fetcher: typeof fetch): Promise<string | undefined> {
  if (asset.format === 'executable') {
    const executable = join(dir, 'payload', 'agy.exe')
    await mkdir(join(dir, 'payload'))
    await download(asset, executable, signal, fetcher)
    return executable
  }
  if (tar === undefined) return
  const archive = join(dir, 'download')
  await download(asset, archive, signal, fetcher)
  const target = join(dir, 'payload')
  await mkdir(target, { mode: 0o700 })
  // Do not allow TAR_OPTIONS, user tool configuration or secrets into the extractor.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:systemroot|windir|tmp|temp|tmpdir)$/iu.test(key)))
  const run = (args: string[]) => exec(tar, args, { cwd: dir, env: { ...env, LC_ALL: 'C' }, signal, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
  const listing = await run(['-tf', archive])
  const verbose = await run(['-tvf', archive])
  const files = validateCliArchive(listing.stdout, verbose.stdout)
  // Search Cursor's package root, never arbitrary runtime files from deeper bundled dependencies.
  const entries = asset.cursorPackage ? asset.entries.flatMap(entry => files.filter(file =>
    basename(file) === entry && file.split('/').length <= 2)) : asset.entries
  if (!entries.some(entry => files.includes(entry))) return
  await run(['-xf', archive, '--no-same-owner', '--no-same-permissions', '-C', target])
  await rm(archive)
  for (const entry of entries) {
    let executable = join(target, entry)
    if (id === 'grok' && entry.endsWith('.br') && files.includes(entry)) {
      const compressed = executable
      executable = executable.slice(0, -3)
      await pipeline(createReadStream(compressed), createBrotliDecompress(), boundedArtifact(MAX_DOWNLOAD_BYTES),
        createWriteStream(executable, { flags: 'wx', mode: 0o700 }), { signal })
      await rm(compressed)
    }
    if (runtimePathExists(id, executable)) return executable
    // Some vendor archives do not preserve an executable mode.
    if (process.platform !== 'win32' && await stat(executable).then(file => file.isFile(), () => false)) {
      await chmod(executable, 0o700)
      return executable
    }
  }
}

type Verification = Extract<CliInstallResult['status'], 'ready' | 'version-failed' | 'protocol-failed' | 'authentication-required'>

interface InstallOptions {
  readonly root: string
  readonly timeoutMs: number | false
  readonly allowed: (id: CliHarnessId) => boolean
  readonly verify: (id: CliHarnessId, executable: string, version: string, signal: AbortSignal) => Promise<Verification>
  readonly fetcher?: typeof fetch
  readonly onActivated?: (id: CliHarnessId) => Promise<void>
  readonly logger?: (id: CliHarnessId, error: unknown) => void
}

interface Ticket {
  readonly asset: CliAsset
  readonly tar?: string
  readonly expires: number
  readonly token: string
}

/** Keep failed candidates unselected and never replace an executable in use by a running turn. */
export class CliInstaller {
  private readonly tickets = new Map<CliHarnessId, Ticket>()
  private readonly lifetime = new AbortController()
  private busy = false

  constructor(private readonly options: InstallOptions) {
    if (!isAbsolute(options.root)) throw new Error('CLI runtime storage must be absolute')
  }

  /** Abort pending downloads and subprocesses when the plugin is removed. */
  dispose(): void { this.lifetime.abort() }

  /** Read the managed CLI path without bypassing the user's configured override. */
  async selected(id: CliHarnessId): Promise<string | undefined> {
    const parent = join(this.options.root, id)
    const relative = await readFile(join(parent, 'active.json'), 'utf8').then(text => {
      const parsed = z.string().safeParse(JSON.parse(text))
      return parsed.success ? parsed.data : undefined
    }).catch(() => undefined)
    if (relative === undefined || !/^candidate-[A-Za-z0-9]+\/payload\//u.test(relative) || !safeMember(relative)) return
    const path = join(parent, relative)
    const resolved = await realpath(path).catch(() => undefined)
    const root = await realpath(parent).catch(() => undefined)
    return root !== undefined && resolved?.startsWith(`${root}${sep}`) && runtimePathExists(id, path) ? path : undefined
  }

  /** Resolve an official candidate and issue a short-lived single-use confirmation. */
  async plan(id: CliHarnessId): Promise<CliInstallPlan> {
    if (this.options.timeoutMs === false || !this.options.allowed(id)) throw new Error('CLI installation blocked by local runtime policy')
    const { url, name } = cliChannels[id]
    const host = localPlatform()
    if (host === undefined || (process.platform !== 'win32' && process.getuid?.() === 0)) {
      return { kind: 'manual', url, reason: 'platform' }
    }
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(METADATA_TIMEOUT_MS)])
    const asset = await resolveCliAsset(id, host, signal, this.options.fetcher)
    if (asset === undefined) return { kind: 'manual', url, reason: 'platform' }
    const tar = asset.format === 'archive' ? await systemTar() : undefined
    if (asset.format === 'archive' && tar === undefined) return { kind: 'manual', url, reason: 'extractor' }
    const token = randomUUID()
    this.tickets.set(id, { asset, ...(tar === undefined ? {} : { tar }), token, expires: Date.now() + TICKET_LIFETIME_MS })
    return { kind: 'install', url, channel: name, version: asset.version, ticket: token }
  }

  /** Switch the managed path only if the exact confirmed build passes verification. */
  async install(id: CliHarnessId, token: string): Promise<CliInstallResult> {
    if (this.busy) return { status: 'busy' }
    const ticket = this.tickets.get(id)
    if (this.options.timeoutMs === false || !this.options.allowed(id) || ticket?.token !== token || ticket.expires <= Date.now()) return { status: 'expired' }
    this.tickets.delete(id)
    this.busy = true
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.options.timeoutMs)])
    let candidate: string | undefined
    let marker: string | undefined
    let selected = false
    const { version } = ticket.asset
    try {
      const parent = join(this.options.root, id)
      await mkdir(parent, { recursive: true, mode: 0o700 })
      candidate = await mkdtemp(join(parent, 'candidate-'))
      const executable = await stage(id, ticket.asset, candidate, ticket.tar, signal, this.options.fetcher ?? fetch)
      if (executable === undefined || !(await realpath(executable)).startsWith(`${await realpath(candidate)}${sep}`)) {
        return { status: 'version-failed', version }
      }
      const status = await this.options.verify(id, executable, version, signal)
      if (status !== 'ready') return { status, version }
      signal.throwIfAborted()
      if (!this.options.allowed(id)) return { status: 'expired' }
      marker = join(parent, `active-${randomUUID()}.json`)
      await writeFile(marker, JSON.stringify(executable.slice(parent.length + 1).split(sep).join('/')), { flag: 'wx', mode: 0o600 })
      await rename(marker, join(parent, 'active.json'))
      selected = true
      await this.options.onActivated?.(id).catch(error => this.options.logger?.(id, error))
      return { status: 'ready', version }
    } catch (error) {
      this.options.logger?.(id, error)
      return { status: 'install-failed', version }
    } finally {
      try {
        if (marker !== undefined) await rm(marker, { force: true })
        if (!selected && candidate !== undefined) await rm(candidate, { recursive: true, force: true })
      } catch (error) {
        this.options.logger?.(id, error)
      } finally { this.busy = false }
    }
  }
}
