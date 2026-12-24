/**
 * Inspect and persist Together's preference for DSH's `session-query-sqlite`
 * full-text index across DSH versions.
 *
 * Persists to `$DSH_HOME/federated-harness/session-search.json` instead of
 * editing `cordis.patch.yml` at runtime, because remounting
 * `session-query-sqlite` cascades a Cordis disposal of `SessionController` and
 * interrupts active sessions. The saved preference is applied at boot by the
 * `permission-preset` `internal/config` hook.
 * @module dsh-federated-harness/session-search-config
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'

/** SQLite full-text index opening phases supported by DSH 0.2.2+ / 0.3+. */
export type SessionSearchOpenAt = 'startup' | 'first-search' | 'never'

/** Reasons why Together cannot toggle full-text session search. */
export type SessionSearchUnavailableReason =
  | 'no-session-query'
  | 'no-sqlite-entry'
  | 'no-config-editor'
  | 'unsupported-dsh-version'

/** Live host capability and saved preference for full-text session search. */
export interface SessionSearchStatus {
  readonly available: boolean
  /** Desired state (saved Together preference if present, otherwise current runtime state). */
  readonly enabled: boolean
  /** Current running process's SQLite index state (`openAt !== 'never'`). */
  readonly activeEnabled: boolean
  /** True when the saved preference differs from the running process and takes effect on restart. */
  readonly restartRequired: boolean
  readonly configurable: boolean
  readonly reason?: SessionSearchUnavailableReason
  readonly openAt?: SessionSearchOpenAt
  readonly path?: string
}

interface LoaderEntryLike {
  readonly options?: {
    readonly id?: string
    readonly name?: string
    readonly config?: Record<string, unknown>
  }
  readonly fiber?: {
    readonly config?: Record<string, unknown>
  }
}

interface LoaderLike {
  entries?(): Iterable<LoaderEntryLike>
}

const SQLITE_ENTRY_ID = 'session-query-sqlite'
const SQLITE_PACKAGE_NAME = '@deepseek-ai/dsh-session-query-sqlite'

function isOpenAt(value: unknown): value is SessionSearchOpenAt {
  return value === 'startup' || value === 'first-search' || value === 'never'
}

function isSqliteEntry(entry: LoaderEntryLike): boolean {
  return entry.options?.id === SQLITE_ENTRY_ID || entry.options?.name === SQLITE_PACKAGE_NAME
}

function loaderOf(ctx: Context): LoaderLike | undefined {
  return (ctx as unknown as { loader?: LoaderLike }).loader
}

function findSqliteEntry(ctx: Context): LoaderEntryLike | undefined {
  const loader = loaderOf(ctx)
  if (typeof loader?.entries !== 'function') return undefined
  for (const entry of loader.entries()) {
    if (isSqliteEntry(entry)) return entry
  }
  return undefined
}

function readConfigField(entry: LoaderEntryLike, key: string): unknown {
  if (entry.fiber?.config !== undefined && key in entry.fiber.config) return entry.fiber.config[key]
  if (entry.options?.config !== undefined && key in entry.options.config) return entry.options.config[key]
  return undefined
}

/**
 * Resolve the Together-owned preference file for session full-text search.
 * @param dshHome - Optional DSH home override; defaults to `DSH_HOME` or `~/.dsh`.
 * @returns Absolute path to `session-search.json`.
 */
export function sessionSearchPreferencePath(dshHome?: string): string {
  const root = dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(root, 'federated-harness', 'session-search.json')
}

/**
 * Resolve Together's default on-disk SQLite index path for session full-text search.
 * Using a persistent derived index avoids rebuilding the full corpus from scratch
 * in memory after every DSH restart.
 * @param dshHome - Optional DSH home override; defaults to `DSH_HOME` or `~/.dsh`.
 * @returns Absolute path to `session-query.sqlite`.
 */
export function defaultSessionSearchDbPath(dshHome?: string): string {
  const root = dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(root, 'federated-harness', 'session-query.sqlite')
}

/**
 * Read Together's saved session full-text search preference.
 * @param dshHome - Optional DSH home override.
 * @returns Saved boolean preference, or `undefined` when unset or unreadable.
 */
export function readSessionSearchPreference(dshHome?: string): boolean | undefined {
  try {
    const raw = JSON.parse(readFileSync(sessionSearchPreferencePath(dshHome), 'utf8')) as unknown
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      && typeof (raw as { enabled?: unknown }).enabled === 'boolean') {
      return (raw as { enabled: boolean }).enabled
    }
  } catch {
    // Missing or unreadable preference file falls back to the host profile's own config.
  }
  return undefined
}

/**
 * Atomically persist Together's session full-text search preference without
 * touching `cordis.patch.yml` or triggering a Loader hot reload.
 * @param enabled - Whether full-text session search should be enabled on boot.
 * @param dshHome - Optional DSH home override.
 */
export async function writeSessionSearchPreference(enabled: boolean, dshHome?: string): Promise<void> {
  const target = sessionSearchPreferencePath(dshHome)
  await mkdir(dirname(target), { recursive: true })
  const temp = `${target}.${randomUUID()}.tmp`
  const payload = `${JSON.stringify({ enabled }, null, 2)}\n`
  try {
    await writeFile(temp, payload, { encoding: 'utf8', mode: 0o600 })
    await rename(temp, target)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

/**
 * Inspect whether full-text session search is currently active, whether a saved
 * preference is pending restart, and whether the host supports toggling `openAt`.
 * @param ctx - Plugin context.
 * @returns Current runtime and configured status, safe on DSH 0.2.x, 0.3.x, and minimal profiles.
 */
export function readSessionSearchStatus(ctx: Context): SessionSearchStatus {
  const hasSessionQuery = (ctx as unknown as { get?(key: string): unknown }).get?.('sessionQuery') !== undefined
  if (!hasSessionQuery) {
    return {
      available: false,
      enabled: false,
      activeEnabled: false,
      restartRequired: false,
      configurable: false,
      reason: 'no-session-query',
    }
  }
  const entry = findSqliteEntry(ctx)
  if (entry === undefined) {
    return {
      available: true,
      enabled: true,
      activeEnabled: true,
      restartRequired: false,
      configurable: false,
      reason: 'no-sqlite-entry',
    }
  }
  const rawOpenAt = readConfigField(entry, 'openAt')
  const rawPath = readConfigField(entry, 'path')
  const path = typeof rawPath === 'string' && rawPath !== '' ? rawPath : undefined
  // DSH 0.2.2+ / 0.3+ session-query-sqlite resolves `openAt` into fiber.config (defaulting to 'startup').
  // Older releases without `openAt` leave fiber.config without that field and always allow search.
  const hasFiberConfig = entry.fiber?.config !== undefined
  if (rawOpenAt === undefined && hasFiberConfig && !('openAt' in entry.fiber.config)) {
    return {
      available: true,
      enabled: true,
      activeEnabled: true,
      restartRequired: false,
      configurable: false,
      reason: 'unsupported-dsh-version',
      ...(path === undefined ? {} : { path }),
    }
  }
  const openAt: SessionSearchOpenAt = isOpenAt(rawOpenAt) ? rawOpenAt : 'startup'
  const activeEnabled = openAt !== 'never'
  const saved = readSessionSearchPreference()
  const enabled = saved ?? activeEnabled
  const restartRequired = saved !== undefined && saved !== activeEnabled
  return {
    available: true,
    enabled,
    activeEnabled,
    restartRequired,
    configurable: true,
    openAt,
    ...(path === undefined ? {} : { path }),
  }
}

/**
 * Determine whether `dsh_session_query` should expose `action: "search"` right now.
 *
 * Returns `false` when the running SQLite index has `openAt: "never"` (so models
 * never hit `SESSION_QUERY_SEARCH_DISABLED` before a restart) or when the user
 * has disabled search in Together (hiding `search` immediately without hot-reloading).
 * @param ctx - Plugin context.
 * @returns Whether `action: "search"` is currently safe and enabled to advertise.
 */
export function isSessionSearchEnabled(ctx: Context): boolean {
  const entry = findSqliteEntry(ctx)
  if (entry === undefined) return true
  const rawOpenAt = readConfigField(entry, 'openAt')
  if (rawOpenAt === 'never') return false
  return readSessionSearchPreference() !== false
}

/**
 * Persist Together's session full-text search preference (`first-search` vs `never`)
 * for the next DSH boot without remounting `session-query-sqlite` or disrupting
 * active sessions.
 * @param ctx - Plugin context.
 * @param enabled - Whether full-text session search should be enabled.
 * @returns Updated status including `restartRequired`.
 */
export async function setSessionSearchEnabled(ctx: Context, enabled: boolean): Promise<SessionSearchStatus> {
  const status = readSessionSearchStatus(ctx)
  if (!status.available) {
    throw new Error('Current DSH profile does not provide the sessionQuery service.')
  }
  if (!status.configurable) {
    throw new Error(
      status.reason === 'unsupported-dsh-version'
        ? 'Current DSH version does not support toggling session-query-sqlite openAt.'
        : 'Current DSH profile does not support toggling session-query-sqlite.',
    )
  }
  await writeSessionSearchPreference(enabled)
  return readSessionSearchStatus(ctx)
}
