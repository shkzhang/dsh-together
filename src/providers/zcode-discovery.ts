/** Resolve the installed ZCode app without starting it or reading account data. */
import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { win32 } from 'node:path'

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
