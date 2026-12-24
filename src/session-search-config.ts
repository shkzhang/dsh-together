/**
 * Inspect and persist Together's preference for session full-text search.
 *
 * Together now serves `dsh_session_query(action="search")` via its own
 * incremental low-memory SQLite FTS5 index (`together-session-search.sqlite`)
 * instead of official `session-query-sqlite`, so toggling search applies
 * immediately without restarting DSH or touching `cordis.patch.yml`.
 * @module dsh-federated-harness/session-search-config
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defaultTogetherSearchDbPath } from './session-search-index.ts'

/** SQLite full-text index opening phases retained for status shape compatibility. */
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
  /** Desired state (saved Together preference if present, otherwise default enabled). */
  readonly enabled: boolean
  /** Current running process's Together search state (applies immediately). */
  readonly activeEnabled: boolean
  /** Always false for Together's built-in index because changes apply live. */
  readonly restartRequired: boolean
  readonly configurable: boolean
  readonly reason?: SessionSearchUnavailableReason
  readonly openAt?: SessionSearchOpenAt
  readonly path?: string
}

function hasSessionBackend(ctx: Context): boolean {
  const getter = (ctx as unknown as { get?(key: string): unknown }).get
  if (typeof getter !== 'function') return false
  return getter.call(ctx, 'sessionPersistence') !== undefined || getter.call(ctx, 'sessionQuery') !== undefined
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
 * @param dshHome - Optional DSH home override; defaults to `DSH_HOME` or `~/.dsh`.
 * @returns Absolute path to `together-session-search.sqlite`.
 */
export function defaultSessionSearchDbPath(dshHome?: string): string {
  return defaultTogetherSearchDbPath(dshHome)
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
    // Missing or unreadable preference file falls back to enabled by default.
  }
  return undefined
}

/**
 * Atomically persist Together's session full-text search preference without
 * touching `cordis.patch.yml` or triggering a Loader hot reload.
 * @param enabled - Whether Together's full-text session search should be enabled.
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
 * Inspect whether Together's built-in full-text session search is available and enabled.
 * @param ctx - Plugin context.
 */
export function readSessionSearchStatus(ctx: Context): SessionSearchStatus {
  if (!hasSessionBackend(ctx)) {
    return {
      available: false,
      enabled: false,
      activeEnabled: false,
      restartRequired: false,
      configurable: false,
      reason: 'no-session-query',
    }
  }
  const enabled = readSessionSearchPreference() !== false
  return {
    available: true,
    enabled,
    activeEnabled: enabled,
    restartRequired: false,
    configurable: true,
    openAt: enabled ? 'first-search' : 'never',
    path: defaultTogetherSearchDbPath(),
  }
}

/**
 * Determine whether `dsh_session_query` should expose `action: "search"` right now.
 * @param ctx - Plugin context.
 */
export function isSessionSearchEnabled(ctx: Context): boolean {
  if (!hasSessionBackend(ctx)) return false
  return readSessionSearchPreference() !== false
}

/**
 * Persist Together's session full-text search preference. Takes effect immediately
 * on the live `dsh_session_query` tool without restarting DSH.
 * @param ctx - Plugin context.
 * @param enabled - Whether full-text session search should be enabled.
 */
export async function setSessionSearchEnabled(ctx: Context, enabled: boolean): Promise<SessionSearchStatus> {
  const status = readSessionSearchStatus(ctx)
  if (!status.available) {
    throw new Error('Current DSH profile does not provide a session persistence or query service.')
  }
  await writeSessionSearchPreference(enabled)
  return readSessionSearchStatus(ctx)
}
