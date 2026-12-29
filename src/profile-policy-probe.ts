/** Offline release-age check for changed profile pins. Never runs pnpm in the live profile. */
import { execFile } from 'node:child_process'
import { copyFile, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { parseReleaseAgeFailure, type ReleaseAgeExemptEntry } from './plugin-update-contract.ts'

interface PolicyProbe {
  readonly manager: unknown
  readonly cacheDir: string
  readonly roots: readonly ReleaseAgeExemptEntry[]
  readonly candidates: readonly ReleaseAgeExemptEntry[]
  readonly excluded: readonly string[]
  readonly age?: number
}

/** Use only the launcher's bundled absolute pnpm invocation, never PATH or a request parameter. */
function bundledPnpm(manager: unknown) {
  if (!manager || typeof manager !== 'object' || !('command' in manager) || !('args' in manager)) return
  const { command, args } = manager
  if (typeof command !== 'string' || !isAbsolute(command) || !Array.isArray(args)) return
  const entry = args.at(-1)
  if (typeof entry !== 'string' || !isAbsolute(entry) || basename(entry) !== 'pnpm.mjs') return
  if (args.length !== 1 && !(args.length === 2 && args[0] === '--expose-internals')) return
  return { command, args: args.length === 1 ? [entry] : ['--expose-internals', entry] }
}

/** Only a non-interactive, strict pnpm refusal with exact versions is evidence. */
export async function probeReleaseAge(input: PolicyProbe): Promise<ReleaseAgeExemptEntry[]> {
  const pm = bundledPnpm(input.manager)
  if (!pm || !input.roots.length || input.candidates.length > 50) return []
  const dir = await mkdtemp(join(tmpdir(), 'together-policy-'))
  try {
    // pnpm 11's metadata cache. Do not copy npmrc, scripts, links, the store or the profile's lockfile.
    const cache = join(dir, 'cache')
    let remaining = 32 * 1024 * 1024
    for (const name of new Set(input.candidates.map(entry => entry.name))) {
      let copied = false
      for (const kind of ['metadata', 'metadata-full']) {
        const relative = join('v12', kind, 'https%3A+registry.npmjs.org', `${name}.jsonl`)
        const source = join(input.cacheDir, relative)
        const info = await lstat(source).catch(() => undefined)
        if (!info?.isFile()) continue
        remaining -= info.size
        if (remaining < 0) return []
        const dest = join(cache, relative)
        await mkdir(dirname(dest), { recursive: true })
        await copyFile(source, dest)
        copied = true
      }
      if (!copied) return []
    }
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      private: true, dependencies: Object.fromEntries(input.roots.map(({ name, version }) => [name, version])),
    }))
    await writeFile(join(dir, 'pnpm-workspace.yaml'), JSON.stringify({
      packages: ['.'], autoInstallPeers: false, minimumReleaseAgeStrict: true,
      minimumReleaseAge: input.age, minimumReleaseAgeExclude: input.excluded,
    }))
    const output = await new Promise<string>(resolve => {
      execFile(pm.command, [...pm.args, 'install', '--offline', '--lockfile-only', '--ignore-scripts',
        '--config.ignore-pnpmfile=true', '--no-frozen-lockfile', '--config.manage-package-manager-versions=false'], {
        cwd: dir, windowsHide: true, timeout: 7000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
        env: {
          ELECTRON_RUN_AS_NODE: '1', CI: 'true', NO_COLOR: '1', HOME: dir, USERPROFILE: dir,
          TMPDIR: dir, TEMP: dir, TMP: dir, PNPM_HOME: join(dir, 'pnpm'), XDG_CACHE_HOME: cache,
          PNPM_CONFIG_CACHE_DIR: cache, PNPM_CONFIG_STORE_DIR: join(dir, 'store'),
          PNPM_CONFIG_REGISTRY: 'https://registry.npmjs.org/',
          ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: dir, APPDATA: dir } : {}),
        },
      }, (error, stdout, stderr) => resolve(error?.code === 1 && !error.killed && !error.signal ? `${stdout}\n${stderr}` : ''))
    })
    const result = parseReleaseAgeFailure(output)
    if (result?.code !== 'ERR_PNPM_NO_MATURE_MATCHING_VERSION') return []
    const allowed = new Set(input.candidates.map(entry => `${entry.name}@${entry.version}`))
    if (result.packages.some(pkg => !allowed.has(pkg.spec) || input.excluded.includes(pkg.spec))) return []
    return result.packages.map(({ name, version }) => ({ name, version }))
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 2 })
  }
}
