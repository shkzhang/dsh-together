/**
 * Persistent WAL SQLite store for sidecar AI-generated tool call summaries.
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync`) with WAL mode, prepared
 * statements, an in-memory 32-session LRU cache, per-session monotonic revision
 * counters (for zero-payload HTTP 304 polls), and bounded row retention.
 * @module dsh-together/tool-summary-store
 */
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { ApprovalPromptLocale } from './auto-approve-prompt.ts'

/** One persisted concise description of a tool call. */
export interface ToolSummaryRecord {
  readonly sessionId: string
  readonly callId: string
  readonly toolName: string
  readonly summary: string
  readonly locale: ApprovalPromptLocale
  readonly provider?: string
  readonly model?: string
  readonly createdAt: number
}

/** Options controlling cache and retention bounds. */
export interface ToolSummaryStoreOptions {
  /** Maximum number of sessions kept hydrated in memory. Defaults to 32. */
  readonly maxCachedSessions?: number
  /** Maximum total rows retained on disk before oldest entries are pruned. Defaults to 20,000. */
  readonly maxStoredRows?: number
  /** Number of writes between periodic retention checks. Defaults to 200. */
  readonly pruneIntervalWrites?: number
  /** Maximum records returned per session query. Defaults to 300. */
  readonly maxPerSession?: number
  /** Optional error reporter for best-effort persistence failures. */
  readonly onError?: (error: unknown) => void
}

const DEFAULT_MAX_CACHED_SESSIONS = 32
const DEFAULT_MAX_STORED_ROWS = 20_000
const DEFAULT_PRUNE_INTERVAL_WRITES = 200
const DEFAULT_MAX_PER_SESSION = 1_000

interface StoredRow {
  session_id: string
  call_id: string
  tool_name: string
  summary: string
  locale: string
  provider: string
  model: string
  created_at: number
}

interface PreparedStatements {
  readonly selectSession: StatementSync
  readonly upsert: StatementSync
  readonly countAll: StatementSync
  readonly pruneOldest: StatementSync
  readonly deleteAll: StatementSync
}

function rowToRecord(row: StoredRow): ToolSummaryRecord {
  return {
    sessionId: row.session_id,
    callId: row.call_id,
    toolName: row.tool_name,
    summary: row.summary,
    locale: row.locale === 'zh' ? 'zh' : 'en',
    ...(row.provider === '' ? {} : { provider: row.provider }),
    ...(row.model === '' ? {} : { model: row.model }),
    createdAt: row.created_at,
  }
}

/**
 * Resolve the default SQLite file path under the federated-harness data root.
 * @param dataRoot - Directory holding plugin state (e.g. `~/.dsh/federated-harness`).
 */
export function toolSummaryDbPath(dataRoot: string): string {
  return join(dataRoot, 'tool-summaries-v1.sqlite')
}

/**
 * Bounded, high-performance store for tool call summaries. Falls back cleanly
 * to in-memory-only mode if SQLite cannot be opened (e.g. read-only home).
 */
export class ToolSummaryStore {
  private readonly maxCachedSessions: number
  private readonly maxStoredRows: number
  private readonly pruneIntervalWrites: number
  private readonly maxPerSession: number
  private readonly onError: ((error: unknown) => void) | undefined

  private db: DatabaseSync | undefined
  private stmts: PreparedStatements | undefined
  private dbUnavailable = false
  private writesSincePrune = 0

  /** LRU cache: insertion order tracks recency (oldest first). */
  private readonly cache = new Map<string, Map<string, ToolSummaryRecord>>()
  private readonly hydrated = new Set<string>()
  private readonly revisions = new Map<string, number>()

  constructor(
    private readonly dbPath: string,
    options: ToolSummaryStoreOptions = {},
  ) {
    this.maxCachedSessions = Math.max(1, options.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS)
    this.maxStoredRows = Math.max(10, options.maxStoredRows ?? DEFAULT_MAX_STORED_ROWS)
    this.pruneIntervalWrites = Math.max(1, options.pruneIntervalWrites ?? DEFAULT_PRUNE_INTERVAL_WRITES)
    this.maxPerSession = Math.max(10, options.maxPerSession ?? DEFAULT_MAX_PER_SESSION)
    this.onError = options.onError
  }

  private ensureOpen(): PreparedStatements | undefined {
    if (this.stmts !== undefined) return this.stmts
    if (this.dbUnavailable) return undefined
    try {
      mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 })
      const sqlite = process.getBuiltinModule('node:sqlite') as { DatabaseSync: typeof DatabaseSync } | undefined
      if (sqlite?.DatabaseSync === undefined) {
        this.dbUnavailable = true
        return undefined
      }
      const db = new sqlite.DatabaseSync(this.dbPath)
      try {
        try { chmodSync(this.dbPath, 0o600) } catch { /* ignore */ }
        db.exec(`
          PRAGMA busy_timeout = 5000;
          PRAGMA journal_mode = WAL;
          PRAGMA synchronous = NORMAL;
          PRAGMA temp_store = MEMORY;
          CREATE TABLE IF NOT EXISTS tool_summaries (
            session_id TEXT NOT NULL,
            call_id TEXT NOT NULL,
            tool_name TEXT NOT NULL,
            summary TEXT NOT NULL,
            locale TEXT NOT NULL,
            provider TEXT NOT NULL DEFAULT '',
            model TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            PRIMARY KEY (session_id, call_id)
          );
          CREATE INDEX IF NOT EXISTS idx_tool_summaries_session_created
            ON tool_summaries (session_id, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_tool_summaries_created
            ON tool_summaries (created_at DESC);
        `)
        this.db = db
        this.stmts = {
          selectSession: db.prepare(`
            SELECT session_id, call_id, tool_name, summary, locale, provider, model, created_at
            FROM tool_summaries
            WHERE session_id = ?
            ORDER BY created_at DESC
            LIMIT ?
          `),
          upsert: db.prepare(`
            INSERT INTO tool_summaries (session_id, call_id, tool_name, summary, locale, provider, model, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(session_id, call_id) DO UPDATE SET
              tool_name = excluded.tool_name,
              summary = excluded.summary,
              locale = excluded.locale,
              provider = excluded.provider,
              model = excluded.model,
              created_at = excluded.created_at
          `),
          countAll: db.prepare('SELECT COUNT(*) AS total FROM tool_summaries'),
          pruneOldest: db.prepare(`
            DELETE FROM tool_summaries
            WHERE rowid IN (
              SELECT rowid FROM tool_summaries
              ORDER BY created_at ASC, rowid ASC
              LIMIT ?
            )
          `),
          deleteAll: db.prepare('DELETE FROM tool_summaries'),
        }
        return this.stmts
      } catch (error) {
        try { db.close() } catch { /* ignore */ }
        throw error
      }
    } catch (error) {
      this.dbUnavailable = true
      this.onError?.(error)
      return undefined
    }
  }

  private touchCache(sessionId: string, map: Map<string, ToolSummaryRecord>): void {
    this.cache.delete(sessionId)
    this.cache.set(sessionId, map)
    while (this.cache.size > this.maxCachedSessions) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
      this.hydrated.delete(oldest)
    }
  }

  private bumpRevision(sessionId: string): void {
    this.revisions.set(sessionId, (this.revisions.get(sessionId) ?? 0) + 1)
  }

  private hydrate(sessionId: string): Map<string, ToolSummaryRecord> {
    const existing = this.cache.get(sessionId)
    if (existing !== undefined && this.hydrated.has(sessionId)) {
      this.touchCache(sessionId, existing)
      return existing
    }
    const merged = new Map<string, ToolSummaryRecord>()
    const stmts = this.ensureOpen()
    if (stmts !== undefined) {
      try {
        const rows = (stmts.selectSession.all(sessionId, this.maxPerSession) as unknown as StoredRow[]).reverse()
        for (const row of rows) {
          const rec = rowToRecord(row)
          merged.set(rec.callId, rec)
        }
      } catch (error) {
        this.onError?.(error)
      }
    }
    if (existing !== undefined) {
      for (const [callId, rec] of existing) merged.set(callId, rec)
    }
    this.touchCache(sessionId, merged)
    this.hydrated.add(sessionId)
    return merged
  }

  /** @returns Whether the session has already been loaded from SQLite into memory. */
  isHydrated(sessionId: string): boolean {
    return this.hydrated.has(sessionId) || this.dbUnavailable
  }

  /** @returns Monotonic revision counter for conditional ETag responses. */
  revision(sessionId: string): number {
    return this.revisions.get(sessionId) ?? 0
  }

  /** @returns Existing summary for one call, checking memory first then SQLite. */
  get(sessionId: string, callId: string): ToolSummaryRecord | undefined {
    const map = this.hydrate(sessionId)
    return map.get(callId)
  }

  /**
   * List summaries for one session in chronological order.
   * @param sessionId - Session identifier.
   * @param since - Optional exclusive `createdAt` lower bound.
   */
  list(sessionId: string, since = 0): readonly ToolSummaryRecord[] {
    if (sessionId === '') return []
    const map = this.hydrate(sessionId)
    if (map.size === 0) return []
    const values = [...map.values()]
    return since > 0 ? values.filter(item => item.createdAt > since) : values
  }

  /** Store or update one tool summary in memory and SQLite. */
  put(record: ToolSummaryRecord): void {
    const map = this.cache.get(record.sessionId) ?? new Map<string, ToolSummaryRecord>()
    map.set(record.callId, record)
    if (map.size > this.maxPerSession) {
      const oldestKey = map.keys().next().value
      if (oldestKey !== undefined) map.delete(oldestKey)
    }
    this.touchCache(record.sessionId, map)
    this.bumpRevision(record.sessionId)

    const stmts = this.ensureOpen()
    if (stmts === undefined) return
    try {
      stmts.upsert.run(
        record.sessionId,
        record.callId,
        record.toolName,
        record.summary,
        record.locale,
        record.provider ?? '',
        record.model ?? '',
        record.createdAt,
      )
      this.writesSincePrune += 1
      if (this.writesSincePrune >= this.pruneIntervalWrites) {
        this.writesSincePrune = 0
        const countRow = stmts.countAll.get() as { total?: number } | undefined
        const total = typeof countRow?.total === 'number' ? countRow.total : 0
        if (total > this.maxStoredRows) {
          stmts.pruneOldest.run(total - this.maxStoredRows)
        }
      }
    } catch (error) {
      this.onError?.(error)
    }
  }

  /** Clear all cached and persisted summaries. */
  clear(): void {
    for (const sessionId of [...new Set([...this.cache.keys(), ...this.revisions.keys()])]) {
      this.bumpRevision(sessionId)
    }
    this.cache.clear()
    this.hydrated.clear()
    const stmts = this.ensureOpen()
    if (stmts === undefined) return
    try {
      stmts.deleteAll.run()
    } catch (error) {
      this.onError?.(error)
    }
  }

  /** Close the underlying SQLite connection. */
  dispose(): void {
    this.stmts = undefined
    const db = this.db
    this.db = undefined
    if (db !== undefined) {
      try { db.close() } catch { /* ignore */ }
    }
  }
}
