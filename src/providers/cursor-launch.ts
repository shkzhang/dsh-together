/** Resolve the runtime adjacent to an official Windows Cursor launcher without invoking cmd.exe. */
import { readdir } from 'node:fs/promises'
import { win32 } from 'node:path'
import { isWindowsCursorShim, runtimePathExists } from '../runtime-paths.ts'
import { resolveHostExecutable } from './codex-launch.ts'

/** Executable identity for settings, plus the absolute argv prefix for launch. */
export interface CursorLaunch {
  readonly source: 'explicit' | 'path' | 'managed'
  readonly executable: string
  readonly argv: readonly [string, ...string[]]
  readonly env: Readonly<Record<string, string>>
}

const windowsNames = ['cursor-agent.exe', 'agent.cmd', 'cursor-agent.cmd'] as const
const windowsVersion = /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d{2}-\d{2}-\d{2})?-[0-9a-f]+$/iu

async function versions(root: string): Promise<readonly string[]> {
  try {
    return (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(String(error.code))) return []
    throw error
  }
}

/**
 * @param binaryPath - Optional absolute path to the executable or official shim.
 * @param env - Host Profile environment overrides for Cursor.
 * @param host - Platform and inherited environment of the executing machine.
 * @param isFile - Test for an installed, accessible runtime file.
 * @param readVersions - List directories in the launcher's installed versions folder.
 * @returns An absolute native executable prefix, without a shell or a global Node dependency.
 */
export async function resolveCursorLaunch(
  binaryPath: string | undefined,
  env: Readonly<Record<string, string>>,
  host: Pick<NodeJS.Process, 'platform' | 'env'> = process,
  isFile: (path: string) => boolean = path => runtimePathExists('cursor', path),
  readVersions: (root: string) => Promise<readonly string[]> = versions,
): Promise<CursorLaunch> {
  const windows = host.platform === 'win32'
  let packaged: readonly [string, string] | undefined
  const launch = await resolveHostExecutable('agent', binaryPath, env, host, async candidate => {
    if (!isFile(candidate)) return false
    if (!windows || !isWindowsCursorShim(candidate)) return true
    const root = win32.dirname(candidate)
    if (!isFile(win32.join(root, 'cursor-agent.ps1'))) return false
    const prefix = (dir: string): readonly [string, string] | undefined => {
      const node = win32.join(dir, 'node.exe')
      const entry = win32.join(dir, 'index.js')
      return isFile(node) && isFile(entry) ? [node, entry] : undefined
    }
    packaged = prefix(root)
    if (packaged !== undefined) return true
    const versionRoot = win32.join(root, 'versions')
    const names = (await readVersions(versionRoot)).filter(name => windowsVersion.test(name))
      .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }))
    for (const name of names) {
      packaged = prefix(win32.join(versionRoot, name))
      if (packaged !== undefined) return true
    }
    return false
  }, undefined, windowsNames)
  return packaged === undefined ? { ...launch, argv: [launch.executable], env }
    : { ...launch, argv: packaged, env: { ...env, CURSOR_INVOKED_AS: win32.basename(launch.executable) } }
}
