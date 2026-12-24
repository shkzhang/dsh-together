/** Resolve the installed ZCode app without starting it or reading account data. */
import { execFileSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { runtimePathExists, zcodeCorePath } from '../runtime-paths.ts'

const ZCODE_BUNDLE_ID = 'dev.zcode.app'
const ZCODE_SIGNING_REQUIREMENT =
  `anchor apple generic and identifier "${ZCODE_BUNDLE_ID}" and certificate leaf[subject.OU] = "8A5X4JJ39T"`

function indexedMacApps(): readonly string[] {
  try {
    return execFileSync('/usr/bin/mdfind', ['-0', `kMDItemCFBundleIdentifier == "${ZCODE_BUNDLE_ID}"`], {
      encoding: 'utf8', timeout: 1000, maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    }).split('\0')
  } catch (error) {
    // Spotlight can be off or exclude a volume; the manual path still works.
    if (error instanceof Error) return []
    throw error
  }
}

function signedMacApp(path: string, timeout: number): boolean {
  try {
    const bundle = realpathSync(path)
    const core = zcodeCorePath(bundle)
    if (core === bundle || realpathSync(core) !== core) return false
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', `-R=${ZCODE_SIGNING_REQUIREMENT}`, bundle], {
      timeout, stdio: 'ignore',
    })
    return true
  } catch (error) {
    // Unverifiable indexed matches require an explicit path selection.
    if (error instanceof Error) return false
    throw error
  }
}

/**
 * @param home - The Host user's home directory.
 * @param indexed - Spotlight matches by bundle identifier, read only if standard locations fail.
 * @param usable - Validate the app structure and readable core.
 * @param signed - Validate the publisher signature of an indexed app.
 * @returns The first usable standard installation or publisher-signed indexed ZCode core.
 */
export function findMacZcodeCore(
  home: string,
  indexed: () => readonly string[] = indexedMacApps,
  usable = (path: string) => runtimePathExists('zcode', path),
  signed = signedMacApp,
): string | undefined {
  const standard = ['/Applications/ZCode.app', posix.join(home, 'Applications', 'ZCode.app')]
  const found = standard.find(usable)
  if (found !== undefined) return posix.join(found, 'Contents', 'Resources', 'glm', 'zcode.cjs')
  const candidates = indexed()
  const deadline = performance.now() + 2_000
  for (const path of candidates) {
    if (!posix.isAbsolute(path) || !/\.app$/iu.test(path)
      || /[\u0000-\u001f\u007f]/u.test(path) || !usable(path)) continue
    const remaining = Math.floor(deadline - performance.now())
    if (remaining <= 0) break
    if (signed(path, remaining)) return posix.join(path, 'Contents', 'Resources', 'glm', 'zcode.cjs')
  }
  return undefined
}

// Uninstall rows expose custom install locations, including non-system drives.
const installLocationQuery = String.raw`
$ProgressPreference = 'SilentlyContinue'
$locations = @(foreach ($hive in @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
)) {
  Get-ItemProperty -Path "$hive\*" -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.DisplayName -match '^ZCode(?:\s|$)' -and $_.InstallLocation -is [string]) { $_.InstallLocation }
  }
})
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $locations -Compress)))
`

function localDirectory(path: string | undefined): path is string {
  return path !== undefined && /^[a-z]:[\\/]/iu.test(path) && !/[:"<>|?*\u0000-\u001f]/u.test(path.slice(2))
}

function readRegisteredLocations(env: NodeJS.ProcessEnv): readonly string[] {
  const systemRoot = env['SystemRoot'] ?? env['WINDIR']
  if (!localDirectory(systemRoot)) return []
  const powerShell = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const encoded = Buffer.from(installLocationQuery, 'utf16le').toString('base64')
  try {
    const output = execFileSync(powerShell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8', windowsHide: true, timeout: 3000, maxBuffer: 64 * 1024,
      env: { SystemRoot: systemRoot, WINDIR: systemRoot }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const locations: unknown = JSON.parse(Buffer.from(output.trim(), 'base64').toString('utf8'))
    return Array.isArray(locations) ? locations.filter((entry): entry is string => typeof entry === 'string') : []
  } catch (error) {
    // Standard installation paths remain available when registry discovery is blocked.
    if (error instanceof Error) return []
    throw error
  }
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() === true
  } catch (error) {
    // An inaccessible installation cannot be used by this Host.
    if (error instanceof Error && 'code' in error) return false
    throw error
  }
}

/**
 * @param env - Windows application and system directories.
 * @param registered - Deferred lookup of custom installation directories.
 * @param isFile - Check that a packaged app file is usable as a regular file.
 * @returns The first desktop installation's adjacent agent core, if found.
 */
export function findWindowsZcodeCore(
  env: NodeJS.ProcessEnv,
  registered: () => readonly string[] = () => readRegisteredLocations(env),
  isFile: (path: string) => boolean = isRegularFile,
): string | undefined {
  const roots = [
    ...(localDirectory(env['LOCALAPPDATA']) ? [win32.join(env['LOCALAPPDATA'], 'Programs', 'ZCode')] : []),
    ...[env['ProgramFiles'], env['ProgramFiles(x86)']].filter(localDirectory).map(path => win32.join(path, 'ZCode')),
  ]
  const core = (root: string): string | undefined => {
    const executable = win32.join(root, 'resources', 'glm', 'zcode.cjs')
    return isFile(win32.join(root, 'ZCode.exe')) && isFile(executable) ? executable : undefined
  }
  for (const root of roots) {
    const found = core(root)
    if (found !== undefined) return found
  }
  for (const root of registered()) {
    const location = root.trim()
    if (!localDirectory(location)) continue
    const found = core(location)
    if (found !== undefined) return found
  }
  return undefined
}
