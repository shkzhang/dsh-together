/** Private audit reader. The JSONL files are authoritative; SQLite only indexes byte ranges. */
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, mkdirSync, openSync, readSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'

const legacy = workerData.path
const directory = `${legacy}.d`
const month = /^\d{4}-\d{2}\.jsonl$/u
const digest = text => createHash('sha256').update(text).digest()
const filePath = name => name === '' ? legacy : join(directory, name)

const schema = `PRAGMA busy_timeout=5000;
  PRAGMA journal_mode=WAL;
  PRAGMA synchronous=NORMAL;
  PRAGMA temp_store=MEMORY;
  CREATE TABLE IF NOT EXISTS files(name TEXT PRIMARY KEY, identity TEXT, bytes INTEGER, mtime REAL, cursor INTEGER);
  CREATE TABLE IF NOT EXISTS reviews(file TEXT, session TEXT, id TEXT, call TEXT, action BLOB,
    started INTEGER, terminal INTEGER, pos INTEGER, bytes INTEGER, PRIMARY KEY(file, session, id));
  CREATE INDEX IF NOT EXISTS by_session ON reviews(session, started DESC);
  CREATE INDEX IF NOT EXISTS by_call ON reviews(call, started DESC) WHERE call IS NOT NULL;
  CREATE INDEX IF NOT EXISTS by_action ON reviews(action, started DESC) WHERE action IS NOT NULL;`

function openIndex() {
  let index
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    index = new DatabaseSync(join(directory, 'offsets-v1.sqlite'))
    index.exec(schema)
    return index
  } catch (error) {
    index?.close()
    // Corrupt or unwritable caches must not prevent reading the original files.
    if (!['EROFS', 'EACCES', 'EPERM', 'ERR_SQLITE_ERROR'].includes(error.code)) throw error
    const temporary = new DatabaseSync('')
    temporary.exec(schema)
    return temporary
  }
}

const db = openIndex()
const indexedFiles = db.prepare('SELECT name, identity, bytes, mtime FROM files')
const forgetFile = db.prepare('DELETE FROM files WHERE name=?')
const state = db.prepare('SELECT * FROM files WHERE name=?')
const checkpoint = db.prepare('INSERT OR REPLACE INTO files VALUES (?,?,?,?,?)')
const remove = db.prepare('DELETE FROM reviews WHERE file=?')
const insert = db.prepare(`INSERT INTO reviews VALUES(?,?,?,?,?,?,?,?,?)
  ON CONFLICT(file,session,id) DO UPDATE SET call=excluded.call,action=excluded.action,
  terminal=excluded.terminal,pos=excluded.pos,bytes=excluded.bytes,started=excluded.started
  WHERE excluded.terminal >= reviews.terminal`)
const queries = Object.fromEntries(['session','call','action'].map(key => [key,
  db.prepare(`SELECT file,pos,bytes FROM reviews WHERE ${key}=? ORDER BY started DESC,rowid DESC LIMIT ?`)]))

/** Cached file metadata from the last synced state so unchanged lookups avoid write transactions and openSync. */
const statCache = new Map()
let statCachePrimed = false

function primeStatCache() {
  if (statCachePrimed) return
  statCache.clear()
  for (const row of indexedFiles.all()) {
    statCache.set(row.name, { identity: row.identity, bytes: row.bytes, mtime: row.mtime })
  }
  statCachePrimed = true
}

function decode(line) {
  let r
  try { r = JSON.parse(line) } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
  if (typeof r?.sessionId !== 'string' || typeof r.id !== 'string' || !Number.isFinite(r.startedAt)
    || typeof r.toolName !== 'string' || !['reviewing','approved','denied','escalated','failed'].includes(r.status)
    || (r.action !== undefined && typeof r.action !== 'string')
    || (r.rationale !== undefined && typeof r.rationale !== 'string')) return undefined
  return r
}

function indexLine(name, pos, bytes) {
  const r = decode(bytes.toString('utf8'))
  if (r) insert.run(name, r.sessionId, r.id, typeof r.callId === 'string' ? r.callId : null,
    r.action === undefined ? null : digest(r.action), r.startedAt, Number(r.status !== 'reviewing'), pos, bytes.length)
}

/** Keep byte offsets across split UTF-8 characters. Revisit any unfinished tail on append. */
function scan(fd, name, cursor, size) {
  const buffer = Buffer.allocUnsafe(Math.min(128 * 1024, size - cursor))
  const fragments = []
  for (let pos = cursor; pos < size;) {
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - pos), pos)
    if (!count) throw new Error('Audit file truncated during indexing')
    const chunk = buffer.subarray(0, count)
    let start = 0
    for (let end; (end = chunk.indexOf(10, start)) !== -1; start = end + 1) {
      const last = chunk.subarray(start, end)
      indexLine(name, cursor, fragments.length ? Buffer.concat([...fragments, last]) : last)
      fragments.length = 0
      cursor = pos + end + 1
    }
    if (start < count) fragments.push(Buffer.from(chunk.subarray(start)))
    pos += count
  }
  // Legacy exports may end with a complete JSON object but no newline.
  if (name === '' && fragments.length) indexLine(name, cursor, Buffer.concat(fragments))
  return cursor
}

function readRecord(fd, fileSize, pos, bytes) {
  if (bytes < 1 || pos < 0 || pos + bytes > fileSize) return undefined
  const buf = Buffer.allocUnsafe(bytes)
  for (let offset = 0; offset < bytes;) {
    const count = readSync(fd, buf, offset, bytes - offset, pos + offset)
    if (!count) return undefined
    offset += count
  }
  return decode(buf.toString('utf8'))
}

function refresh(name, fd) {
  const stat = fstatSync(fd)
  if (!stat.isFile()) throw Object.assign(new Error('Audit path is not a regular file'), { code: 'EISDIR' })
  const { dev, ino, size, mtimeMs } = stat
  const identity = `${dev}:${ino}`
  const last = state.get(name)
  if (last?.identity === identity && last.bytes === size && last.mtime === mtimeMs) {
    return { identity, bytes: size, mtime: mtimeMs }
  }
  const extend = last?.identity === identity && size > last.bytes
  if (!extend) remove.run(name)
  const cursor = scan(fd, name, extend ? last.cursor : 0, size)
  checkpoint.run(name, identity, size, mtimeMs, cursor)
  return { identity, bytes: size, mtime: mtimeMs }
}

function lookup({ kind, key, limit }) {
  const handles = new Map()
  const sizes = new Map()
  const ensureOpen = name => {
    const existing = handles.get(name)
    if (existing !== undefined) return existing
    try {
      const fd = openSync(filePath(name), 'r')
      const stat = fstatSync(fd)
      if (!stat.isFile()) {
        closeSync(fd)
        throw Object.assign(new Error('Audit path is not a regular file'), { code: 'EISDIR' })
      }
      handles.set(name, fd)
      sizes.set(name, stat.size)
      return fd
    } catch (error) {
      if (error.code === 'ENOENT') return undefined
      throw error
    }
  }
  try {
    primeStatCache()
    let segments = []
    try { segments = readdirSync(directory).filter(name => month.test(name)).sort() }
    catch (error) { if (error.code !== 'ENOENT') throw error }

    const present = new Map()
    for (const name of ['', ...segments]) {
      try {
        const stat = statSync(filePath(name))
        if (!stat.isFile()) throw Object.assign(new Error('Audit path is not a regular file'), { code: 'EISDIR' })
        present.set(name, { identity: `${stat.dev}:${stat.ino}`, bytes: stat.size, mtime: stat.mtimeMs })
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }

    const removed = []
    for (const name of statCache.keys()) {
      if (!present.has(name)) removed.push(name)
    }
    const changed = []
    for (const [name, meta] of present) {
      const cached = statCache.get(name)
      if (!cached || cached.identity !== meta.identity || cached.bytes !== meta.bytes || cached.mtime !== meta.mtime) {
        changed.push(name)
      }
    }

    if (removed.length > 0 || changed.length > 0) {
      const changedFds = new Map()
      for (const name of changed) {
        const fd = ensureOpen(name)
        if (fd !== undefined) changedFds.set(name, fd)
        else removed.push(name)
      }
      const nextCache = new Map(statCache)
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const name of removed) {
          remove.run(name)
          forgetFile.run(name)
          nextCache.delete(name)
        }
        for (const [name, fd] of changedFds) {
          const syncedMeta = refresh(name, fd)
          nextCache.set(name, syncedMeta)
          sizes.set(name, syncedMeta.bytes)
        }
        db.exec('COMMIT')
        statCache.clear()
        for (const [name, meta] of nextCache) statCache.set(name, meta)
      } catch (error) {
        db.exec('ROLLBACK')
        statCachePrimed = false
        throw error
      }
    }

    const hits = queries[kind].all(kind === 'action' ? digest(key) : key, limit)
    if (hits.length === 0) return []
    const records = []
    for (const hit of hits.reverse()) {
      const fd = ensureOpen(hit.file)
      if (fd === undefined) continue
      const r = readRecord(fd, sizes.get(hit.file) ?? fstatSync(fd).size, hit.pos, hit.bytes)
      if (r && (kind === 'session' ? r.sessionId : kind === 'call' ? r.callId : r.action) === key) records.push(r)
    }
    return records
  } finally {
    for (const fd of handles.values()) closeSync(fd)
  }
}

parentPort.on('message', request => {
  try { parentPort.postMessage({ id: request.id, records: lookup(request) }) }
  catch (error) { parentPort.postMessage({ id: request.id, error: String(error) }) }
})
