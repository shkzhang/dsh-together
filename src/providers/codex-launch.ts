/** Codex executable selection for the local DSH Host. */
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, posix, resolve, win32 } from 'node:path'
import { z } from 'zod'

/** Executable source; bundled mode is an explicit compatibility choice. */
export type CodexLaunchMode = 'system' | 'bundled'

interface CodexLaunchConfig {
  readonly launchMode: CodexLaunchMode
  readonly binaryPath?: string
  readonly env: Record<string, string>
  readonly home?: string
}

/** Resolved executable prefix and environment overrides for a Codex process. */
export type CodexLaunch = {
  readonly executable: string
  readonly argv: readonly [string, ...string[]]
  readonly env: Readonly<Record<string, string>>
} & ({ readonly source: 'explicit' | 'path' | 'managed' } | { readonly source: 'bundled'; readonly version: string })

const require = createRequire(import.meta.url)
const shimManifest = z.object({ version: z.string().min(1), bin: z.object({ codex: z.string().min(1) }) })

/** Find the configured PATH entry using the Host platform's environment key rules. */
function pathEntry(env: NodeJS.ProcessEnv, windows: boolean): string | undefined {
  return windows ? Object.entries(env).findLast(([key]) => key.toUpperCase() === 'PATH')?.[1] : env.PATH
}

const windowsPathCommand = Buffer.from(`
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
$user = [Environment]::GetEnvironmentVariable('Path', 'User')
[Console]::Write(($machine, $user -join ';'))
`, 'utf16le').toString('base64')

let pendingWindowsPath: Promise<string> | undefined

/** Read persisted PATH for the current Windows user without changing the Host environment. */
function readWindowsPath(env: NodeJS.ProcessEnv): Promise<string> {
  const systemRoot = env.SystemRoot ?? env.WINDIR
  if (process.platform !== 'win32' || systemRoot === undefined || !/^[a-z]:[\\/]/iu.test(systemRoot)) return Promise.resolve('')
  if (pendingWindowsPath !== undefined) return pendingWindowsPath
  const powerShell = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  pendingWindowsPath = new Promise<string>(resolvePath => {
    execFile(powerShell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', windowsPathCommand], {
      cwd: systemRoot, windowsHide: true, encoding: 'utf8', timeout: 3000, maxBuffer: 256 * 1024,
      env: Object.fromEntries(Object.entries(env).filter(([key]) => !/key|secret|token|password/iu.test(key))),
    }, (error, stdout) => resolvePath(error === null ? stdout : ''))
  }).finally(() => { pendingWindowsPath = undefined })
  return pendingWindowsPath
}

async function executable(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false
    await access(path, constants.X_OK)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(String(error.code))) return false
    throw error
  }
}

/** Resolve a shell-free Codex invocation independently of the turn working directory.
 * @param config - Deployment settings resolved by the plugin.
 * @param host - The executing Host's platform and process environment.
 * @param canExecute - File and execution access check on the Host filesystem.
 * @returns An absolute executable prefix and environment overrides for this invocation.
 */
export async function resolveCodexLaunch(
  config: CodexLaunchConfig,
  host: Pick<NodeJS.Process, 'platform' | 'env' | 'execPath' | 'versions'> = process,
  canExecute: (path: string) => Promise<boolean> = executable,
): Promise<CodexLaunch> {
  const windows = host.platform === 'win32'
  const env = { ...config.env }
  if (config.home !== undefined) {
    if (windows) for (const key of Object.keys(env)) if (key.toUpperCase() === 'CODEX_HOME') delete env[key]
    env.CODEX_HOME = config.home
  }
  if (config.launchMode === 'bundled') {
    if (config.binaryPath !== undefined) throw new Error('codex.binaryPath is only valid with codex.launchMode: system')
    const manifestPath = require.resolve('@openai/codex/package.json')
    const manifest = shimManifest.parse(require(manifestPath))
    const executable = resolve(dirname(manifestPath), manifest.bin.codex)
    return {
      executable,
      source: 'bundled',
      version: manifest.version,
      argv: [host.execPath, executable],
      env: host.versions.electron === undefined ? env : { ...env, ELECTRON_RUN_AS_NODE: '1' },
    }
  }
  const discovered = await resolveHostExecutable('codex', config.binaryPath, env, host, canExecute)
  return { ...discovered, argv: [discovered.executable], env }
}

/** Resolve an existing native CLI without shell wrappers or workspace-relative PATH entries.
 * @param command - Native CLI basename, without the Windows extension.
 * @param binaryPath - Optional absolute executable pin.
 * @param env - Explicit environment overrides for the CLI.
 * @param host - Executing Host platform and inherited environment.
 * @param canExecute - Check the selected path without running it.
 * @param persistedPath - Read the current Windows machine and user PATH after an inherited lookup misses.
 * @param windowsAlternates - Adapter-owned additional Windows launcher basenames.
 * @returns The launcher and how it was located.
 */
export async function resolveHostExecutable(
  command: string,
  binaryPath: string | undefined,
  env: NodeJS.ProcessEnv,
  host: Pick<NodeJS.Process, 'platform' | 'env'> = process,
  canExecute: (path: string) => Promise<boolean> = executable,
  persistedPath: (env: NodeJS.ProcessEnv) => Promise<string> = readWindowsPath,
  windowsAlternates: readonly string[] = [],
): Promise<{ readonly executable: string; readonly source: 'explicit' | 'path' }> {
  const windows = host.platform === 'win32'
  const paths = windows ? win32 : posix
  // A Windows rooted path such as `\bin\codex.exe` still depends on the current drive.
  const absolute = (value: string) => paths.isAbsolute(value) && (!windows || /^(?:[a-z]:|[\\/]{2})/iu.test(value))
  const names = windows ? [`${command}.exe`, ...windowsAlternates] : [command]
  if (binaryPath !== undefined) {
    const binary = binaryPath
    if (!absolute(binary)) throw new Error(`${command}.binaryPath must be an absolute path on the DSH Host`)
    if (windows && paths.extname(binary).toLowerCase() !== '.exe' && !windowsAlternates.includes(paths.basename(binary).toLowerCase())) {
      throw new Error(`${command}.binaryPath must point to a native .exe on Windows; .cmd and .bat wrappers are not supported`)
    }
    if (!(await canExecute(binary))) throw new Error(`${command}.binaryPath is missing or not executable on the DSH Host: ${binary}`)
    return { source: 'explicit', executable: binary }
  }
  const override = pathEntry(env, windows)
  const find = async (search: string) => {
    for (const raw of search.split(paths.delimiter)) {
      const dir = windows && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw
      if (!absolute(dir)) continue
      for (const name of names) {
        const binary = paths.join(dir, name)
        if (await canExecute(binary)) return binary
      }
    }
  }
  const found = await find(override ?? pathEntry(host.env, windows) ?? '')
    ?? (windows && override === undefined ? await find(await persistedPath(host.env)) : undefined)
  if (found !== undefined) return { source: 'path', executable: found }
  throw new Error(`${command === 'codex' ? 'Codex' : command} ${windows ? names.join(' / ') : 'CLI'} was not found on the DSH Host PATH; install it or set ${command}.binaryPath`)
}
