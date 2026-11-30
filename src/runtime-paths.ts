/** Local runtime paths entered by the user, independent of Host Profile pins. */
import { constants, accessSync, statSync } from 'node:fs'
import { join, posix, win32 } from 'node:path'
import { isRuntimePathHarness, type RuntimePathHarnessId } from './harness-ids.ts'

/** Saved path overrides. A write patch can use an empty string to clear an entry. */
export type RuntimePaths = Readonly<Partial<Record<RuntimePathHarnessId, string>>>

/** @param path - A selected ZCode application or core. @returns The core file path. */
export function zcodeCorePath(path: string): string {
  return posix.extname(path).toLowerCase() === '.app' ? join(path, 'Contents', 'Resources', 'glm', 'zcode.cjs') : path
}

/** Accept only full local paths of the kind the adapter can launch. */
export function isRuntimePath(id: RuntimePathHarnessId, path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (/[\u0000-\u001f\u007f]/u.test(path) || path === '') return false
  if (platform === 'win32') {
    if (!/^[a-z]:[\\/]/iu.test(path) || /[:*?"<>|]/u.test(path.slice(2))) return false
    return win32.extname(path).toLowerCase() === (id === 'zcode' ? '.cjs' : '.exe')
      || (id === 'cursor' && isWindowsCursorShim(path))
  }
  return posix.isAbsolute(path) && (id !== 'zcode' || posix.extname(path) === '.cjs'
    || (platform === 'darwin' && posix.extname(path).toLowerCase() === '.app'))
}

/** Identify the official Cursor launcher filenames accepted by the local runtime path editor. */
export function isWindowsCursorShim(path: string): boolean {
  return /^(?:agent|cursor-agent)\.cmd$/iu.test(win32.basename(path))
}

/** Read valid stored overrides without touching the filesystem paths they name. */
export function parseStoredRuntimePaths(value: unknown): RuntimePaths {
  const paths: Partial<Record<RuntimePathHarnessId, string>> = {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return paths
  for (const [id, path] of Object.entries(value)) {
    if (isRuntimePathHarness(id) && typeof path === 'string' && isRuntimePath(id, path)) paths[id] = path
  }
  return paths
}

/** Validate the targeted local file without running it. */
export function runtimePathExists(id: RuntimePathHarnessId, path: string): boolean {
  try {
    const file = id === 'zcode' ? zcodeCorePath(path) : path
    if (file !== path && !statSync(join(path, 'Contents', 'Info.plist')).isFile()) return false
    if (!statSync(file).isFile()) return false
    accessSync(file, id === 'zcode' ? constants.R_OK : constants.X_OK)
    return true
  } catch (error) {
    // Missing and unreadable files are both unsuitable as configured runtimes.
    if (error instanceof Error && 'code' in error) return false
    throw error
  }
}

/** Merge user edits without dropping other Harness paths. Invalid edits leave the document unchanged. */
export function patchRuntimePaths(
  stored: RuntimePaths | undefined, input: unknown, editable: (id: RuntimePathHarnessId) => boolean,
): RuntimePaths {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error('Invalid runtime paths')
  const next = { ...stored }
  for (const [id, value] of Object.entries(input)) {
    if (!isRuntimePathHarness(id) || !editable(id) || typeof value !== 'string') throw new Error('Runtime path is not editable')
    const path = value.trim()
    if (path === '') delete next[id]
    else {
      if (!isRuntimePath(id, path) || !runtimePathExists(id, path)) throw new Error('Expected an existing local runtime file at an absolute path')
      next[id] = path
    }
  }
  return next
}
