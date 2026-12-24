/**
 * Together-owned incremental, low-memory SQLite FTS5 session search engine.
 *
 * Bypasses official `@deepseek-ai/dsh-session-query-sqlite` (which loads every
 * unindexed session across all workspaces into memory before committing and can
 * OOM large local histories) AND bypasses full-file JSONL log materialization
 * by streaming `.jsonl.zstd` / `.jsonl` files frame-by-frame on disk:
 * - Decodes concatenated RFC 8878 Zstandard frames one frame at a time with
 *   Node's built-in `node:zlib` (`zstdDecompressSync`), pre-filtering lines
 *   before `JSON.parse()` so huge `tool/result` / `request/context` records
 *   never enter the V8 heap.
 * - Tracks `byte_offset` + file `revision` (`size:mtimeMs`) in SQLite so
 *   unchanged sessions require zero file opens and growing sessions only read
 *   newly appended bytes.
 * - Indexes only visible human `user/message` and `assistant/message` text
 *   blocks plus `session/title`, with per-message and per-session size caps.
 * - Supports single-workspace (`cwd`), explicit `cwd`, and cross-workspace
 *   (`all`) queries, live in-memory session freshness via `ctx.sessions`,
 *   event-loop yielding, and bounded per-call cold-index time budgets.
 * - Falls back cleanly to `ctx.sessionPersistence` in non-FS / test setups.
 * @module dsh-federated-harness/session-search-index
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { open as fsOpen, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { zstdDecompressSync } from 'node:zlib'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'

const SCHEMA_VERSION = 2
const DEFAULT_SYNC_BUDGET_MS = 8_000
const DEFAULT_MAX_MESSAGE_CHARS = 16_384
const DEFAULT_MAX_SESSION_CHARS = 512_000
const SQLITE_CACHE_KIB = 8_000 // ~8 MiB page cache cap
const MAX_TITLE_CHARS = 256
const ZSTD_MAGIC = 0xfd2fb528
const HEADER_PROBE_BYTES = 16_384
const MAX_READ_CHUNK_BYTES = 8 * 1024 * 1024 // 8 MiB chunk cap when reading large files
const YIELD_EVERY_FRAMES = 250

/** Structural subset of `SessionPersistenceSnapshot` from `@deepseek-ai/dsh-session-persistence`. */
export interface SessionPersistenceSnapshotLike {
  readonly header: SessionHeader
  readonly revision: string
  readonly eventCount?: number
  readonly sizeBytes?: number
}

/** Structural subset of `SessionHandle` from `@deepseek-ai/dsh-session-persistence`. */
export interface SessionHandleLike {
  readonly id: SessionId
  readonly header: SessionHeader
  read(offset?: number, length?: number, options?: { readonly signal?: AbortSignal }): Promise<{ readonly events: readonly SessionEvent[] }>
  close(): Promise<void>
}

/** Structural subset of `ctx.sessionPersistence`. */
export interface SessionPersistenceLike {
  list(options?: { readonly signal?: AbortSignal }): Promise<readonly SessionPersistenceSnapshotLike[]>
  open(id: SessionId, access: 'read', options?: { readonly signal?: AbortSignal }): Promise<SessionHandleLike>
}

/** Structural subset of an in-memory `Session` from `ctx.sessions`. */
export interface LiveSessionLike {
  readonly header: SessionHeader
  readonly seq: number
  snapshotEvents(): readonly SessionEvent[]
}

/** Structural subset of `ctx.sessions`. */
export interface LiveSessionsLike {
  list(): readonly LiveSessionLike[]
}

/** Construction options for {@link TogetherSessionSearchIndex}. */
export interface TogetherSessionSearchOptions {
  /** On-disk SQLite path or `':memory:'`. Defaults to `$DSH_HOME/federated-harness/together-session-search.sqlite`. */
  readonly dbPath?: string
  /** Optional explicit sessions root directory on disk (defaults to `$DSH_HOME/sessions` when present). */
  readonly sessionsDir?: string
  /** Wall-clock budget (ms) spent indexing unindexed sessions during one search call. Defaults to 8000. */
  readonly syncBudgetMs?: number
  /** Maximum characters indexed per visible message. Defaults to 16384. */
  readonly maxMessageChars?: number
  /** Maximum total visible characters indexed per session (keeps newest messages). Defaults to 512000. */
  readonly maxSessionChars?: number
  /** Optional persistence provider override (defaults to `ctx.get('sessionPersistence')`). */
  readonly getPersistence?: () => SessionPersistenceLike | undefined
  /** Optional live sessions provider override (defaults to `ctx.get('sessions')`). */
  readonly getLiveSessions?: () => LiveSessionsLike | undefined
}

/** Query parameters accepted by {@link TogetherSessionSearchIndex.search}. */
export interface TogetherSearchRequest {
  readonly query: string
  /** Target workspace path, or `undefined` to search across all workspaces. */
  readonly cwd?: string
  readonly role: 'all' | 'user' | 'assistant'
  readonly limit: number
  readonly anchor?: { readonly createdAt: number; readonly id: string }
  readonly signal: AbortSignal
}

/** One verified matching session hit (latest matching visible message in that session). */
export interface TogetherSearchHit {
  readonly sessionId: SessionId
  readonly cwd: string
  readonly createdAt: number
  readonly title?: string
  readonly seq: number
  readonly role: 'user' | 'assistant'
  readonly text: string
}

/** Paginated search result returned by {@link TogetherSessionSearchIndex.search}. */
export interface TogetherSearchResult {
  readonly items: readonly TogetherSearchHit[]
  readonly hasMore: boolean
  readonly unreadableCount: number
  readonly indexing?: {
    readonly indexed: number
    readonly total: number
    readonly complete: false
  }
}

interface StoredSessionRow {
  readonly id: string
  readonly cwd: string
  readonly created_at: number
  readonly revision: string
  readonly next_seq: number
  readonly byte_offset: number
  readonly file_path: string | null
  readonly title: string | null
  readonly status: string
}

interface ExtractedMessage {
  readonly seq: number
  readonly role: 'user' | 'assistant'
  readonly text: string
}

interface ExtractedSlice {
  readonly messages: readonly ExtractedMessage[]
  readonly title?: string
  readonly nextSeq: number
  readonly byteOffset?: number
}

interface QueryRow {
  readonly session_id: string
  readonly cwd: string
  readonly created_at: number
  readonly title: string | null
  readonly seq: number
  readonly role: 'user' | 'assistant'
  readonly text: string
}

interface DiskSessionFile {
  readonly filePath: string
  readonly size: number
  readonly mtimeMs: number
  readonly revision: string
  readonly compressed: boolean
}

interface ZstdFrameRange {
  readonly start: number
  readonly end: number
}

/**
 * Resolve the default on-disk SQLite index path owned by Together.
 * Separate from official `session-query.sqlite` so the two never contend.
 * @param dshHome - Optional DSH home override; defaults to `DSH_HOME` or `~/.dsh`.
 */
export function defaultTogetherSearchDbPath(dshHome?: string): string {
  const root = dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(root, 'federated-harness', 'together-session-search.sqlite')
}

function defaultSessionsDir(dshHome?: string): string {
  const root = dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(root, 'sessions')
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve) })
}

function clampString(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, maxChars)
}

function isRelevantJsonLine(line: string): boolean {
  return line.includes('"user/message"')
    || line.includes('"assistant/message"')
    || line.includes('"session/title"')
}

function extractVisibleMessage(event: SessionEvent, maxMessageChars: number): ExtractedMessage | undefined {
  const candidate = event.type === 'user/message' && event.data.source?.kind === 'user'
    ? event.data
    : event.type === 'assistant/message'
      ? event.data.message
      : undefined
  if (!candidate) return undefined
  const text = candidate.content
    .flatMap(block => block.type === 'text' ? [block.text] : [])
    .join('\n')
  if (text.length === 0) return undefined
  return {
    seq: Number(event.seq),
    role: candidate.role,
    text: clampString(text, maxMessageChars),
  }
}

function extractTitle(event: SessionEvent): string | undefined {
  if ((event.type as string) !== 'session/title') return undefined
  const raw = ((event as { readonly data?: unknown }).data as { readonly title?: unknown } | undefined)?.title
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length === 0 ? undefined : clampString(trimmed, MAX_TITLE_CHARS)
}

function boundCollectedMessages(collected: ExtractedMessage[], maxSessionChars: number): readonly ExtractedMessage[] {
  let totalChars = 0
  let startIndex = collected.length
  for (let index = collected.length - 1; index >= 0; index--) {
    const len = collected[index]!.text.length
    if (totalChars + len > maxSessionChars && startIndex < collected.length) break
    totalChars += len
    startIndex = index
  }
  return startIndex === 0 ? collected : collected.slice(startIndex)
}

function extractSlice(
  events: readonly SessionEvent[],
  baseNextSeq: number,
  maxMessageChars: number,
  maxSessionChars: number,
): ExtractedSlice {
  const collected: ExtractedMessage[] = []
  let title: string | undefined
  let nextSeq = baseNextSeq
  for (let index = 0; index < events.length; index++) {
    const event = events[index]!
    const seq = Number(event.seq)
    if (seq + 1 > nextSeq) nextSeq = seq + 1
    const maybeTitle = extractTitle(event)
    if (maybeTitle !== undefined) title = maybeTitle
    const msg = extractVisibleMessage(event, maxMessageChars)
    if (msg !== undefined) collected.push(msg)
  }
  return {
    messages: boundCollectedMessages(collected, maxSessionChars),
    ...(title === undefined ? {} : { title }),
    nextSeq,
  }
}

/**
 * Scan structurally complete concatenated RFC 8878 Zstandard frames in `buffer`.
 * Stops cleanly before any incomplete trailing frame so incremental appends
 * resume from the last complete frame boundary.
 */
function scanZstdFrames(buffer: Buffer, maxFrames = Number.POSITIVE_INFINITY): { readonly frames: ZstdFrameRange[]; readonly consumed: number } {
  const frames: ZstdFrameRange[] = []
  let offset = 0

  while (offset < buffer.length) {
    if (buffer.length - offset < 4) break
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`invalid zstd frame magic at byte ${String(offset)}`)
    }
    const start = offset
    offset += 4

    if (offset === buffer.length) { offset = start; break }
    const descriptor = buffer.readUInt8(offset++)
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`reserved zstd frame header bit at byte ${String(offset - 1)}`)
    }

    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) { offset = start; break }
    offset += remainingHeaderBytes

    let complete = true
    for (;;) {
      if (buffer.length - offset < 3) { complete = false; break }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) {
        throw new Error(`reserved zstd block type at byte ${String(offset - 3)}`)
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) { complete = false; break }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (!complete) { offset = start; break }

    if (checksum) {
      if (buffer.length - offset < 4) { offset = start; break }
      offset += 4
    }
    frames.push({ start, end: offset })
    if (frames.length >= maxFrames) break
  }

  return { frames, consumed: offset }
}

function parseSessionHeaderLine(line: string, fallbackCreatedAt: number): SessionHeader | undefined {
  const parsed = JSON.parse(line) as {
    readonly type?: unknown
    readonly id?: unknown
    readonly cwd?: unknown
    readonly version?: unknown
    readonly isSeeded?: unknown
    readonly createdAt?: unknown
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  if (typeof parsed.id !== 'string' || parsed.id === '') return undefined
  return {
    id: brandString<SessionId>(parsed.id),
    ...(typeof parsed.cwd === 'string' && parsed.cwd !== '' ? { cwd: parsed.cwd } : {}),
    version: (typeof parsed.version === 'number' ? parsed.version : 4) as SessionHeader['version'],
    isSeeded: Boolean(parsed.isSeeded),
    createdAt: typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt)
      ? parsed.createdAt
      : fallbackCreatedAt,
  }
}

async function readDiskSessionHeader(file: DiskSessionFile): Promise<SessionHeader | undefined> {
  const fh = await fsOpen(file.filePath, 'r')
  try {
    const probeLen = Math.min(file.size, HEADER_PROBE_BYTES)
    if (probeLen <= 0) return undefined
    const buf = Buffer.allocUnsafe(probeLen)
    const { bytesRead } = await fh.read(buf, 0, probeLen, 0)
    const view = buf.subarray(0, bytesRead)
    let firstLine: string
    if (file.compressed) {
      const scan = scanZstdFrames(view, 1)
      if (scan.frames.length === 0) return undefined
      const firstFrame = scan.frames[0]!
      const text = zstdDecompressSync(view.subarray(firstFrame.start, firstFrame.end)).toString('utf8')
      const nl = text.indexOf('\n')
      firstLine = nl >= 0 ? text.slice(0, nl) : text
    } else {
      const text = view.toString('utf8')
      const nl = text.indexOf('\n')
      firstLine = nl >= 0 ? text.slice(0, nl) : text
    }
    if (!firstLine.trim()) return undefined
    return parseSessionHeaderLine(firstLine, Math.floor(file.mtimeMs))
  } finally {
    await fh.close().catch(() => {})
  }
}

function versionRank(name: string): number {
  const match = /^session\.v(\d+)\.jsonl(?:\.zstd)?$/u.exec(name)
  const ver = match ? Number(match[1]) : 0
  return ver * 2 + (name.endsWith('.zstd') ? 1 : 0)
}

async function discoverDiskSessionFiles(root: string, signal: AbortSignal): Promise<readonly DiskSessionFile[]> {
  let wsEntries
  try {
    wsEntries = await readdir(root, { withFileTypes: true })
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const results: DiskSessionFile[] = []
  for (const ws of wsEntries) {
    signal.throwIfAborted()
    if (!ws.isDirectory()) continue
    const wsPath = join(root, ws.name)
    let sessionEntries
    try {
      sessionEntries = await readdir(wsPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sEntry of sessionEntries) {
      if (!sEntry.isDirectory()) continue
      const sPath = join(wsPath, sEntry.name)
      let files: string[]
      try {
        files = await readdir(sPath)
      } catch {
        continue
      }
      let bestName: string | undefined
      let bestRank = -1
      for (const name of files) {
        if (!name.endsWith('.jsonl.zstd') && !name.endsWith('.jsonl')) continue
        const rank = versionRank(name)
        if (rank > bestRank) {
          bestRank = rank
          bestName = name
        }
      }
      if (bestName === undefined) continue
      const filePath = join(sPath, bestName)
      try {
        const st = await stat(filePath)
        if (!st.isFile() || st.size === 0) continue
        const mtimeMs = Math.floor(st.mtimeMs)
        results.push({
          filePath,
          size: st.size,
          mtimeMs,
          revision: `${String(st.size)}:${String(mtimeMs)}`,
          compressed: bestName.endsWith('.zstd'),
        })
      } catch {
        // Session may have been removed concurrently.
      }
    }
  }
  return results
}

function isCorruptionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const msg = error.message.toLowerCase()
  const code = (error as { errcode?: unknown }).errcode
  return code === 11 || code === 26 || msg.includes('malformed') || msg.includes('not a database') || msg.includes('corrupt')
}

function codePointLength(value: string): number {
  let count = 0
  for (const _ of value) count++
  return count
}

function ftsTrigramQuery(needle: string): string {
  return `"${needle.replaceAll('"', '""')}"`
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

function loaderSessionsDir(ctx: Context | undefined): string | undefined {
  const loader = (ctx as unknown as {
    loader?: { entries?(): Iterable<{ options?: { name?: string; config?: Record<string, unknown> }; fiber?: { config?: Record<string, unknown> } }> }
  } | undefined)?.loader
  if (typeof loader?.entries !== 'function') return undefined
  for (const entry of loader.entries()) {
    if (entry.options?.name !== '@deepseek-ai/dsh-session-persistence-jsonl') continue
    const cfg = entry.fiber?.config ?? entry.options?.config
    for (const key of ['baseDir', 'rootDir', 'root', 'dir', 'path']) {
      const value = cfg?.[key]
      if (typeof value === 'string' && value !== '') return value
    }
  }
  return undefined
}

/**
 * Incremental, low-memory SQLite FTS5 session search index owned by Together.
 */
export class TogetherSessionSearchIndex {
  private readonly ctx: Context | undefined
  private readonly dbPath: string | undefined
  private readonly explicitSessionsDir: string | undefined
  private readonly syncBudgetMs: number
  private readonly maxMessageChars: number
  private readonly maxSessionChars: number
  private readonly getPersistenceOverride: (() => SessionPersistenceLike | undefined) | undefined
  private readonly getLiveSessionsOverride: (() => LiveSessionsLike | undefined) | undefined
  private db: DatabaseSync | undefined
  private closed = false
  private syncChain: Promise<void> = Promise.resolve()

  constructor(ctx?: Context, options?: TogetherSessionSearchOptions) {
    this.ctx = ctx
    this.dbPath = options?.dbPath
    this.explicitSessionsDir = options?.sessionsDir
    this.syncBudgetMs = options?.syncBudgetMs ?? DEFAULT_SYNC_BUDGET_MS
    this.maxMessageChars = options?.maxMessageChars ?? DEFAULT_MAX_MESSAGE_CHARS
    this.maxSessionChars = options?.maxSessionChars ?? DEFAULT_MAX_SESSION_CHARS
    this.getPersistenceOverride = options?.getPersistence
    this.getLiveSessionsOverride = options?.getLiveSessions
  }

  private resolvedSessionsDir(): string | undefined {
    if (this.explicitSessionsDir !== undefined) return this.explicitSessionsDir
    // If a test/caller injected a custom persistence provider, honor it instead of scanning the host filesystem.
    if (this.getPersistenceOverride !== undefined) return undefined
    const configured = loaderSessionsDir(this.ctx)
    if (configured !== undefined && existsSync(configured)) return configured
    const candidate = defaultSessionsDir()
    return existsSync(candidate) ? candidate : undefined
  }

  /** Whether a backing session store (on-disk sessions dir, persistence, or live sessions) is reachable. */
  isAvailable(): boolean {
    return this.resolvedSessionsDir() !== undefined
      || this.persistence() !== undefined
      || this.liveSessions() !== undefined
  }

  private resolvedDbPath(): string {
    return this.dbPath ?? defaultTogetherSearchDbPath()
  }

  private persistence(): SessionPersistenceLike | undefined {
    if (this.getPersistenceOverride !== undefined) return this.getPersistenceOverride()
    const service = (this.ctx as unknown as { get?(key: string): unknown } | undefined)?.get?.('sessionPersistence') as Partial<SessionPersistenceLike> | undefined
    return typeof service?.list === 'function' && typeof service?.open === 'function'
      ? (service as SessionPersistenceLike)
      : undefined
  }

  private liveSessions(): LiveSessionsLike | undefined {
    if (this.getLiveSessionsOverride !== undefined) return this.getLiveSessionsOverride()
    const service = (this.ctx as unknown as { get?(key: string): unknown } | undefined)?.get?.('sessions') as Partial<LiveSessionsLike> | undefined
    return typeof service?.list === 'function' ? (service as LiveSessionsLike) : undefined
  }

  private async openDb(): Promise<DatabaseSync> {
    if (this.closed) throw new Error('TogetherSessionSearchIndex is closed.')
    if (this.db !== undefined) return this.db
    const sqlite = await import('node:sqlite')
    const target = this.resolvedDbPath()
    if (target !== ':memory:') {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    }
    const openAndInit = (): DatabaseSync => {
      const db = new sqlite.DatabaseSync(target)
      try {
        if (target !== ':memory:') db.exec('PRAGMA journal_mode = WAL;')
        db.exec(`
          PRAGMA synchronous = NORMAL;
          PRAGMA cache_size = -${String(SQLITE_CACHE_KIB)};
          PRAGMA temp_store = MEMORY;
          PRAGMA busy_timeout = 3000;
        `)
        const versionRow = db.prepare('PRAGMA user_version;').get() as { user_version?: number } | undefined
        if ((versionRow?.user_version ?? 0) !== SCHEMA_VERSION) {
          db.exec(`
            DROP TRIGGER IF EXISTS messages_ai;
            DROP TRIGGER IF EXISTS messages_ad;
            DROP TABLE IF EXISTS messages_fts;
            DROP TABLE IF EXISTS messages;
            DROP TABLE IF EXISTS sessions;
            CREATE TABLE sessions (
              id TEXT PRIMARY KEY,
              cwd TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              revision TEXT NOT NULL,
              next_seq INTEGER NOT NULL DEFAULT 0,
              byte_offset INTEGER NOT NULL DEFAULT 0,
              file_path TEXT,
              title TEXT,
              status TEXT NOT NULL DEFAULT 'ok',
              updated_at INTEGER NOT NULL
            );
            CREATE INDEX idx_sessions_cwd_created
              ON sessions(cwd, created_at DESC, id DESC);
            CREATE INDEX idx_sessions_created
              ON sessions(created_at DESC, id DESC);
            CREATE INDEX idx_sessions_file_path
              ON sessions(file_path);
            CREATE TABLE messages (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              session_id TEXT NOT NULL,
              seq INTEGER NOT NULL,
              role TEXT NOT NULL,
              text TEXT NOT NULL,
              UNIQUE(session_id, seq)
            );
            CREATE INDEX idx_messages_session_seq
              ON messages(session_id, seq DESC);
            CREATE VIRTUAL TABLE messages_fts USING fts5(
              text,
              content='messages',
              content_rowid='id',
              tokenize='trigram'
            );
            CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
              INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
            END;
            CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
              INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
            END;
            PRAGMA user_version = ${String(SCHEMA_VERSION)};
          `)
        }
        return db
      } catch (error: unknown) {
        try { db.close() } catch {}
        throw error
      }
    }

    try {
      this.db = openAndInit()
      return this.db
    } catch (error: unknown) {
      if (target !== ':memory:' && isCorruptionError(error)) {
        rmSync(target, { force: true })
        rmSync(`${target}-wal`, { force: true })
        rmSync(`${target}-shm`, { force: true })
        this.db = openAndInit()
        return this.db
      }
      throw error
    }
  }

  private runTransaction(db: DatabaseSync, work: () => void): void {
    db.exec('BEGIN IMMEDIATE')
    try {
      work()
      db.exec('COMMIT')
    } catch (error: unknown) {
      try { db.exec('ROLLBACK') } catch {}
      throw error
    }
  }

  private replaceSession(
    db: DatabaseSync,
    header: SessionHeader,
    revision: string,
    slice: ExtractedSlice,
    filePath: string | null = null,
  ): void {
    const now = Date.now()
    this.runTransaction(db, () => {
      db.prepare('DELETE FROM messages WHERE session_id = ?').run(String(header.id))
      const insertMessage = db.prepare(
        'INSERT INTO messages (session_id, seq, role, text) VALUES (?, ?, ?, ?)',
      )
      for (const msg of slice.messages) {
        insertMessage.run(String(header.id), msg.seq, msg.role, msg.text)
      }
      db.prepare(`
        INSERT INTO sessions (id, cwd, created_at, revision, next_seq, byte_offset, file_path, title, status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?)
        ON CONFLICT(id) DO UPDATE SET
          cwd = excluded.cwd,
          created_at = excluded.created_at,
          revision = excluded.revision,
          next_seq = excluded.next_seq,
          byte_offset = excluded.byte_offset,
          file_path = COALESCE(excluded.file_path, sessions.file_path),
          title = excluded.title,
          status = 'ok',
          updated_at = excluded.updated_at
      `).run(
        String(header.id),
        header.cwd ?? '',
        Number(header.createdAt),
        revision,
        slice.nextSeq,
        slice.byteOffset ?? 0,
        filePath,
        slice.title ?? null,
        now,
      )
    })
  }

  private appendSessionDelta(
    db: DatabaseSync,
    header: SessionHeader,
    revision: string,
    previousTitle: string | null,
    slice: ExtractedSlice,
    filePath: string | null = null,
  ): void {
    const now = Date.now()
    this.runTransaction(db, () => {
      const insertMessage = db.prepare(
        'INSERT OR REPLACE INTO messages (session_id, seq, role, text) VALUES (?, ?, ?, ?)',
      )
      for (const msg of slice.messages) {
        insertMessage.run(String(header.id), msg.seq, msg.role, msg.text)
      }
      db.prepare(`
        UPDATE sessions
        SET cwd = ?, created_at = ?, revision = ?, next_seq = ?, byte_offset = ?,
            file_path = COALESCE(?, file_path), title = ?, status = 'ok', updated_at = ?
        WHERE id = ?
      `).run(
        header.cwd ?? '',
        Number(header.createdAt),
        revision,
        slice.nextSeq,
        slice.byteOffset ?? 0,
        filePath,
        slice.title ?? previousTitle,
        now,
        String(header.id),
      )
    })
  }

  private saveHeaderOnly(
    db: DatabaseSync,
    header: SessionHeader,
    revision: string,
    filePath: string,
  ): void {
    const now = Date.now()
    this.runTransaction(db, () => {
      db.prepare(`
        INSERT INTO sessions (id, cwd, created_at, revision, next_seq, byte_offset, file_path, title, status, updated_at)
        VALUES (?, ?, ?, ?, 0, 0, ?, NULL, 'header-only', ?)
        ON CONFLICT(id) DO UPDATE SET
          cwd = excluded.cwd,
          created_at = excluded.created_at,
          revision = excluded.revision,
          file_path = excluded.file_path,
          updated_at = excluded.updated_at
        WHERE sessions.status = 'header-only'
      `).run(String(header.id), header.cwd ?? '', Number(header.createdAt), revision, filePath, now)
    })
  }

  private markUnreadable(db: DatabaseSync, header: SessionHeader, revision: string, filePath: string | null = null): void {
    const now = Date.now()
    this.runTransaction(db, () => {
      db.prepare('DELETE FROM messages WHERE session_id = ?').run(String(header.id))
      db.prepare(`
        INSERT INTO sessions (id, cwd, created_at, revision, next_seq, byte_offset, file_path, title, status, updated_at)
        VALUES (?, ?, ?, ?, 0, 0, ?, NULL, 'unreadable', ?)
        ON CONFLICT(id) DO UPDATE SET
          cwd = excluded.cwd,
          created_at = excluded.created_at,
          revision = excluded.revision,
          next_seq = 0,
          byte_offset = 0,
          file_path = COALESCE(excluded.file_path, sessions.file_path),
          title = NULL,
          status = 'unreadable',
          updated_at = excluded.updated_at
      `).run(String(header.id), header.cwd ?? '', Number(header.createdAt), revision, filePath, now)
    })
  }

  private deleteSessions(db: DatabaseSync, ids: readonly string[]): void {
    if (ids.length === 0) return
    this.runTransaction(db, () => {
      const delMsg = db.prepare('DELETE FROM messages WHERE session_id = ?')
      const delSess = db.prepare('DELETE FROM sessions WHERE id = ?')
      for (const id of ids) {
        delMsg.run(id)
        delSess.run(id)
      }
    })
  }

  private loadAllStoredRows(db: DatabaseSync): readonly StoredSessionRow[] {
    return db.prepare(
      'SELECT id, cwd, created_at, revision, next_seq, byte_offset, file_path, title, status FROM sessions',
    ).all() as unknown as StoredSessionRow[]
  }

  /**
   * Stream-extract visible messages and title from an on-disk `.jsonl.zstd` or
   * `.jsonl` session file starting at `startByteOffset`, keeping memory bounded
   * to a single compressed chunk + single decompressed frame at a time.
   */
  private async streamExtractDiskFile(
    file: DiskSessionFile,
    startByteOffset: number,
    baseNextSeq: number,
    signal: AbortSignal,
  ): Promise<ExtractedSlice> {
    const collected: ExtractedMessage[] = []
    let title: string | undefined
    let nextSeq = baseNextSeq
    let carry = ''
    let framesProcessed = 0

    const consumeText = (chunkText: string): void => {
      const combined = carry.length > 0 ? carry + chunkText : chunkText
      const parts = combined.split('\n')
      carry = parts.pop() ?? ''
      for (let i = 0; i < parts.length; i++) {
        const line = parts[i]!
        if (line.length === 0 || !isRelevantJsonLine(line)) continue
        try {
          const ev = JSON.parse(line) as SessionEvent
          const seq = Number(ev.seq)
          if (Number.isFinite(seq) && seq + 1 > nextSeq) nextSeq = seq + 1
          const maybeTitle = extractTitle(ev)
          if (maybeTitle !== undefined) title = maybeTitle
          const msg = extractVisibleMessage(ev, this.maxMessageChars)
          if (msg !== undefined) collected.push(msg)
        } catch {
          // Ignore malformed individual line.
        }
      }
    }

    const fh = await fsOpen(file.filePath, 'r')
    let byteOffset = startByteOffset
    try {
      if (!file.compressed) {
        const chunk = Buffer.allocUnsafe(Math.min(MAX_READ_CHUNK_BYTES, Math.max(1, file.size - startByteOffset)))
        while (byteOffset < file.size) {
          signal.throwIfAborted()
          const toRead = Math.min(chunk.length, file.size - byteOffset)
          const { bytesRead } = await fh.read(chunk, 0, toRead, byteOffset)
          if (bytesRead === 0) break
          byteOffset += bytesRead
          consumeText(chunk.subarray(0, bytesRead).toString('utf8'))
          framesProcessed++
          if (framesProcessed % YIELD_EVERY_FRAMES === 0) await yieldEventLoop()
        }
        if (carry.length > 0 && isRelevantJsonLine(carry)) {
          consumeText('\n')
        }
      } else {
        // Read compressed bytes in bounded chunks, keeping any trailing partial frame across chunk boundaries.
        let pending = Buffer.alloc(0)
        let readPos = startByteOffset
        const readBuf = Buffer.allocUnsafe(Math.min(MAX_READ_CHUNK_BYTES, Math.max(1, file.size - startByteOffset)))
        while (readPos < file.size) {
          signal.throwIfAborted()
          const toRead = Math.min(readBuf.length, file.size - readPos)
          const { bytesRead } = await fh.read(readBuf, 0, toRead, readPos)
          if (bytesRead === 0) break
          readPos += bytesRead
          const slice = readBuf.subarray(0, bytesRead)
          const combined = pending.length > 0 ? Buffer.concat([pending, slice]) : slice
          const scan = scanZstdFrames(combined)
          for (const frame of scan.frames) {
            signal.throwIfAborted()
            const plain = zstdDecompressSync(combined.subarray(frame.start, frame.end)).toString('utf8')
            consumeText(plain)
            framesProcessed++
            if (framesProcessed % YIELD_EVERY_FRAMES === 0) await yieldEventLoop()
          }
          byteOffset += scan.consumed
          pending = scan.consumed < combined.length
            ? Buffer.from(combined.subarray(scan.consumed))
            : Buffer.alloc(0)
        }
      }
    } finally {
      await fh.close().catch(() => {})
    }

    return {
      messages: boundCollectedMessages(collected, this.maxSessionChars),
      ...(title === undefined ? {} : { title }),
      nextSeq,
      byteOffset,
    }
  }

  /** Sync live in-memory sessions (always zero disk I/O). */
  private syncLiveSessions(
    db: DatabaseSync,
    cwd: string | undefined,
    storedById: Map<string, StoredSessionRow>,
    signal: AbortSignal,
  ): Map<string, LiveSessionLike> {
    const liveById = new Map<string, LiveSessionLike>()
    const liveService = this.liveSessions()
    if (liveService === undefined) return liveById

    for (const session of liveService.list()) {
      if (cwd !== undefined && session.header.cwd !== cwd) continue
      liveById.set(String(session.header.id), session)
    }

    for (const [id, live] of liveById) {
      signal.throwIfAborted()
      const existing = storedById.get(id)
      const liveSeq = Number(live.seq)
      if (existing !== undefined && existing.status === 'ok' && existing.next_seq === liveSeq) {
        continue
      }
      const events = live.snapshotEvents()
      const revision = `live:${String(liveSeq)}`
      if (existing !== undefined && existing.status === 'ok' && existing.next_seq > 0 && existing.next_seq <= events.length) {
        const delta = extractSlice(events.slice(existing.next_seq), existing.next_seq, this.maxMessageChars, this.maxSessionChars)
        this.appendSessionDelta(db, live.header, revision, existing.title, delta, existing.file_path)
        storedById.set(id, {
          ...existing,
          revision,
          next_seq: delta.nextSeq,
          title: delta.title ?? existing.title,
        })
      } else {
        const slice = extractSlice(events, 0, this.maxMessageChars, this.maxSessionChars)
        this.replaceSession(db, live.header, revision, slice, existing?.file_path ?? null)
        storedById.set(id, {
          id,
          cwd: live.header.cwd ?? '',
          created_at: Number(live.header.createdAt),
          revision,
          next_seq: slice.nextSeq,
          byte_offset: 0,
          file_path: existing?.file_path ?? null,
          title: slice.title ?? null,
          status: 'ok',
        })
      }
    }
    return liveById
  }

  /** Fast streaming on-disk sync over `$DSH_HOME/sessions`. */
  private async syncDiskScope(
    db: DatabaseSync,
    sessionsRoot: string,
    cwd: string | undefined,
    signal: AbortSignal,
  ): Promise<{ readonly indexed: number; readonly total: number; readonly complete: boolean; readonly unreadableCount: number }> {
    const allRows = this.loadAllStoredRows(db)
    const storedById = new Map<string, StoredSessionRow>()
    const storedByPath = new Map<string, StoredSessionRow>()
    for (const row of allRows) {
      storedById.set(row.id, row)
      if (row.file_path !== null) storedByPath.set(row.file_path, row)
    }

    const liveById = this.syncLiveSessions(db, cwd, storedById, signal)
    const diskFiles = await discoverDiskSessionFiles(sessionsRoot, signal)
    signal.throwIfAborted()

    // Identify files whose header is not yet cached in SQLite, and clean up deleted sessions.
    const liveFilePaths = new Set<string>()
    const targetCandidates: { readonly file: DiskSessionFile; readonly header: SessionHeader; readonly existing: StoredSessionRow | undefined }[] = []

    for (const file of diskFiles) {
      signal.throwIfAborted()
      liveFilePaths.add(file.filePath)
      const cached = storedByPath.get(file.filePath)
      if (cached !== undefined) {
        if (cwd === undefined || cached.cwd === cwd) {
          targetCandidates.push({
            file,
            header: {
              id: brandString<SessionId>(cached.id),
              ...(cached.cwd !== '' ? { cwd: cached.cwd } : {}),
              version: 4,
              isSeeded: false,
              createdAt: cached.created_at,
            },
            existing: cached,
          })
        }
        continue
      }

      // First-time encounter for this file: read only the tiny header frame.
      let header: SessionHeader | undefined
      try {
        header = await readDiskSessionHeader(file)
      } catch {
        header = undefined
      }
      if (header === undefined) continue
      const existingById = storedById.get(String(header.id))
      if (cwd !== undefined && header.cwd !== cwd) {
        // Cache other-workspace header metadata so future workspace searches never re-open this file.
        if (existingById === undefined) {
          this.saveHeaderOnly(db, header, file.revision, file.filePath)
        }
        continue
      }
      targetCandidates.push({ file, header, existing: existingById })
    }

    // Remove sessions whose backing files disappeared and are no longer live.
    const deletedIds: string[] = []
    for (const row of allRows) {
      if (liveById.has(row.id)) continue
      if (row.file_path !== null && !liveFilePaths.has(row.file_path)) {
        deletedIds.push(row.id)
      }
    }
    this.deleteSessions(db, deletedIds)

    // Sort newest-first so cold indexing always prioritizes the most recent conversations.
    targetCandidates.sort((a, b) => {
      const diff = Number(b.header.createdAt) - Number(a.header.createdAt)
      return diff !== 0 ? diff : String(b.header.id).localeCompare(String(a.header.id))
    })

    const stale: typeof targetCandidates = []
    let alreadyUpToDate = liveById.size
    for (const item of targetCandidates) {
      const id = String(item.header.id)
      if (liveById.has(id)) continue
      const existing = item.existing
      if (
        existing !== undefined
        && existing.status !== 'header-only'
        && existing.revision === item.file.revision
        && existing.file_path === item.file.filePath
      ) {
        alreadyUpToDate++
        continue
      }
      stale.push(item)
    }

    const total = alreadyUpToDate + stale.length
    let indexed = alreadyUpToDate
    const deadline = this.syncBudgetMs > 0 && Number.isFinite(this.syncBudgetMs)
      ? Date.now() + this.syncBudgetMs
      : Number.POSITIVE_INFINITY

    let complete = true
    for (let i = 0; i < stale.length; i++) {
      signal.throwIfAborted()
      if (i > 0 && Date.now() >= deadline) {
        complete = false
        break
      }
      const { file, header, existing } = stale[i]!
      try {
        const canResumeBytes = existing !== undefined
          && existing.status === 'ok'
          && existing.file_path === file.filePath
          && existing.byte_offset > 0
          && existing.byte_offset <= file.size
        if (canResumeBytes) {
          const slice = await this.streamExtractDiskFile(file, existing.byte_offset, existing.next_seq, signal)
          this.appendSessionDelta(db, header, file.revision, existing.title, slice, file.filePath)
        } else {
          const slice = await this.streamExtractDiskFile(file, 0, 0, signal)
          this.replaceSession(db, header, file.revision, slice, file.filePath)
        }
      } catch (error: unknown) {
        if (signal.aborted || isAbortError(error)) throw error
        this.markUnreadable(db, header, file.revision, file.filePath)
      }
      indexed++
      await yieldEventLoop()
    }
    if (stale.length > 20) {
      try { db.exec('PRAGMA shrink_memory;') } catch {}
    }

    const unreadableRow = (cwd === undefined
      ? db.prepare("SELECT COUNT(*) AS cnt FROM sessions WHERE status = 'unreadable'").get()
      : db.prepare("SELECT COUNT(*) AS cnt FROM sessions WHERE cwd = ? AND status = 'unreadable'").get(cwd)
    ) as { cnt?: number } | undefined

    return {
      indexed,
      total,
      complete,
      unreadableCount: Number(unreadableRow?.cnt ?? 0),
    }
  }

  /** Fallback sync through `SessionPersistenceLike` (for tests or non-FS persistence backends). */
  private async syncPersistenceScope(
    db: DatabaseSync,
    cwd: string | undefined,
    signal: AbortSignal,
  ): Promise<{ readonly indexed: number; readonly total: number; readonly complete: boolean; readonly unreadableCount: number }> {
    signal.throwIfAborted()
    const persistence = this.persistence()
    const allRows = (cwd === undefined
      ? db.prepare('SELECT id, cwd, created_at, revision, next_seq, byte_offset, file_path, title, status FROM sessions').all()
      : db.prepare('SELECT id, cwd, created_at, revision, next_seq, byte_offset, file_path, title, status FROM sessions WHERE cwd = ?').all(cwd)
    ) as unknown as StoredSessionRow[]
    const stored = new Map<string, StoredSessionRow>()
    for (const row of allRows) stored.set(row.id, row)

    const liveById = this.syncLiveSessions(db, cwd, stored, signal)

    const persistedSnapshots: SessionPersistenceSnapshotLike[] = []
    if (persistence !== undefined) {
      const all = await persistence.list({ signal })
      signal.throwIfAborted()
      for (const snap of all) {
        if (cwd !== undefined && snap.header.cwd !== cwd) continue
        persistedSnapshots.push(snap)
      }
    }

    persistedSnapshots.sort((a, b) => {
      const diff = Number(b.header.createdAt) - Number(a.header.createdAt)
      return diff !== 0 ? diff : String(b.header.id).localeCompare(String(a.header.id))
    })

    const knownIds = new Set<string>()
    for (const snap of persistedSnapshots) knownIds.add(String(snap.header.id))
    for (const id of liveById.keys()) knownIds.add(id)
    const deletedIds: string[] = []
    for (const id of stored.keys()) {
      if (!knownIds.has(id)) deletedIds.push(id)
    }
    this.deleteSessions(db, deletedIds)
    for (const id of deletedIds) stored.delete(id)

    const stale: SessionPersistenceSnapshotLike[] = []
    let alreadyUpToDate = liveById.size
    for (const snap of persistedSnapshots) {
      const id = String(snap.header.id)
      if (liveById.has(id)) continue
      const existing = stored.get(id)
      if (existing !== undefined && existing.status !== 'header-only' && existing.revision === String(snap.revision)) {
        alreadyUpToDate++
        continue
      }
      stale.push(snap)
    }

    const total = alreadyUpToDate + stale.length
    let indexed = alreadyUpToDate
    const deadline = this.syncBudgetMs > 0 && Number.isFinite(this.syncBudgetMs)
      ? Date.now() + this.syncBudgetMs
      : Number.POSITIVE_INFINITY

    let complete = true
    if (persistence !== undefined) {
      for (let i = 0; i < stale.length; i++) {
        signal.throwIfAborted()
        if (i > 0 && Date.now() >= deadline) {
          complete = false
          break
        }
        const snap = stale[i]!
        const id = String(snap.header.id)
        const revision = String(snap.revision)
        const existing = stored.get(id)
        try {
          const handle = await persistence.open(snap.header.id, 'read', { signal })
          try {
            const canDelta = existing !== undefined
              && existing.status === 'ok'
              && existing.next_seq > 0
              && (snap.eventCount === undefined || snap.eventCount >= existing.next_seq)
            if (canDelta) {
              const deltaRead = await handle.read(existing.next_seq, undefined, { signal })
              const slice = extractSlice(deltaRead.events, existing.next_seq, this.maxMessageChars, this.maxSessionChars)
              this.appendSessionDelta(db, snap.header, revision, existing.title, slice)
            } else {
              const fullRead = await handle.read(0, undefined, { signal })
              const slice = extractSlice(fullRead.events, 0, this.maxMessageChars, this.maxSessionChars)
              this.replaceSession(db, snap.header, revision, slice)
            }
          } finally {
            await handle.close().catch(() => {})
          }
        } catch (error: unknown) {
          if (signal.aborted || isAbortError(error)) throw error
          this.markUnreadable(db, snap.header, revision)
        }
        indexed++
        await yieldEventLoop()
      }
    }

    const unreadableRow = (cwd === undefined
      ? db.prepare("SELECT COUNT(*) AS cnt FROM sessions WHERE status = 'unreadable'").get()
      : db.prepare("SELECT COUNT(*) AS cnt FROM sessions WHERE cwd = ? AND status = 'unreadable'").get(cwd)
    ) as { cnt?: number } | undefined

    return {
      indexed,
      total,
      complete,
      unreadableCount: Number(unreadableRow?.cnt ?? 0),
    }
  }

  private queryDb(db: DatabaseSync, request: TogetherSearchRequest): readonly QueryRow[] {
    const needle = request.query.trim()
    const lowerNeedle = needle.toLowerCase()
    const cwdParam = request.cwd ?? null
    const roleParam = request.role
    const anchorCreatedAt = request.anchor?.createdAt ?? null
    const anchorId = request.anchor?.id ?? null
    const fetchLimit = request.limit + 1

    const runLikeScan = (): QueryRow[] => db.prepare(`
      WITH matched AS (
        SELECT m.session_id, MAX(m.seq) AS max_seq
        FROM messages m
        JOIN sessions s ON s.id = m.session_id
        WHERE s.status = 'ok'
          AND (? IS NULL OR s.cwd = ?)
          AND (? = 'all' OR m.role = ?)
          AND (? IS NULL OR s.created_at < ? OR (s.created_at = ? AND s.id < ?))
          AND instr(lower(m.text), ?) > 0
        GROUP BY m.session_id
      )
      SELECT s.id AS session_id, s.cwd, s.created_at, s.title, m.seq, m.role, m.text
      FROM matched
      JOIN sessions s ON s.id = matched.session_id
      JOIN messages m ON m.session_id = matched.session_id AND m.seq = matched.max_seq
      ORDER BY s.created_at DESC, s.id DESC
      LIMIT ?
    `).all(
      cwdParam, cwdParam,
      roleParam, roleParam,
      anchorCreatedAt, anchorCreatedAt, anchorCreatedAt, anchorId,
      lowerNeedle,
      fetchLimit,
    ) as unknown as QueryRow[]

    if (codePointLength(needle) < 3 || needle.includes('\0')) {
      return runLikeScan()
    }

    try {
      return db.prepare(`
        WITH matched AS (
          SELECT m.session_id, MAX(m.seq) AS max_seq
          FROM messages_fts
          JOIN messages m ON m.id = messages_fts.rowid
          JOIN sessions s ON s.id = m.session_id
          WHERE messages_fts MATCH ?
            AND s.status = 'ok'
            AND (? IS NULL OR s.cwd = ?)
            AND (? = 'all' OR m.role = ?)
            AND (? IS NULL OR s.created_at < ? OR (s.created_at = ? AND s.id < ?))
          GROUP BY m.session_id
        )
        SELECT s.id AS session_id, s.cwd, s.created_at, s.title, m.seq, m.role, m.text
        FROM matched
        JOIN sessions s ON s.id = matched.session_id
        JOIN messages m ON m.session_id = matched.session_id AND m.seq = matched.max_seq
        ORDER BY s.created_at DESC, s.id DESC
        LIMIT ?
      `).all(
        ftsTrigramQuery(needle),
        cwdParam, cwdParam,
        roleParam, roleParam,
        anchorCreatedAt, anchorCreatedAt, anchorCreatedAt, anchorId,
        fetchLimit,
      ) as unknown as QueryRow[]
    } catch {
      return runLikeScan()
    }
  }

  /**
   * Synchronize the target scope incrementally and execute a bounded literal
   * substring search across visible messages.
   */
  async search(request: TogetherSearchRequest): Promise<TogetherSearchResult> {
    request.signal.throwIfAborted()
    const db = await this.openDb()
    let syncStats = { indexed: 0, total: 0, complete: true, unreadableCount: 0 }

    const previous = this.syncChain
    let release!: () => void
    this.syncChain = new Promise<void>((resolve) => { release = resolve })
    try {
      await previous
      request.signal.throwIfAborted()
      const diskRoot = this.resolvedSessionsDir()
      syncStats = diskRoot !== undefined
        ? await this.syncDiskScope(db, diskRoot, request.cwd, request.signal)
        : await this.syncPersistenceScope(db, request.cwd, request.signal)
    } finally {
      release()
    }

    request.signal.throwIfAborted()
    const rows = this.queryDb(db, request)
    const lowerNeedle = request.query.trim().toLowerCase()
    const verified: TogetherSearchHit[] = []
    let hasMore = false

    for (const row of rows) {
      if (row.text.toLowerCase().indexOf(lowerNeedle) < 0) continue
      if (verified.length >= request.limit) {
        hasMore = true
        break
      }
      verified.push({
        sessionId: brandString<SessionId>(row.session_id),
        cwd: row.cwd,
        createdAt: Number(row.created_at),
        ...(row.title === null || row.title === '' ? {} : { title: row.title }),
        seq: Number(row.seq),
        role: row.role,
        text: row.text,
      })
    }

    return {
      items: verified,
      hasMore,
      unreadableCount: syncStats.unreadableCount,
      ...(syncStats.complete ? {} : {
        indexing: {
          indexed: syncStats.indexed,
          total: syncStats.total,
          complete: false as const,
        },
      }),
    }
  }

  /** Close the underlying SQLite connection. Safe to call multiple times. */
  close(): void {
    this.closed = true
    if (this.db !== undefined) {
      try { this.db.close() } catch {}
      this.db = undefined
    }
  }
}
