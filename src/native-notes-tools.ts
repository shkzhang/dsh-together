/**
 * DSH-native notes tools: the same session/project notes the federated MCP
 * server exposes to external harnesses, registered through `ctx.tools` so a
 * DSH-native turn can maintain them too. The file layout and 64 KiB cap are
 * shared with the MCP path — both routes read and write the same `notes.md`
 * files under `~/.dsh/federated-harness/`.
 *
 * @module dsh-federated-harness/native-notes-tools
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { federatedRoot, projectNotesFile, sessionNotesFile } from './notes-paths.ts'

/** Shared byte ceiling with the MCP server's notes tools. */
const NOTES_CAP_BYTES = 64 * 1024

/** Shared page size ceiling with the MCP server's notes read. */
const NOTES_PAGE_BYTES = 16 * 1024

interface NotesFileIdentity {
  readonly sessionId: string
  readonly cwd: string | undefined
}

function notesFile(identity: NotesFileIdentity, scope: string, root: string): string {
  if (scope === 'project') {
    if (!identity.cwd) throw new Error('Project notes require a workspace; no session-scope fallback is allowed.')
    return projectNotesFile(root, identity.cwd)
  }
  return sessionNotesFile(root, identity.sessionId)
}

function identityOf(exec: { readonly agent?: { readonly session?: { readonly id?: unknown; readonly header?: { readonly cwd?: unknown } } } }): NotesFileIdentity {
  const session = exec.agent?.session
  return {
    sessionId: String(session?.id ?? ''),
    cwd: typeof session?.header?.cwd === 'string' ? session.header.cwd : undefined,
  }
}

function scopeOf(args: unknown): string {
  const scope = (args as { scope?: unknown } | undefined)?.scope
  return scope === 'project' ? 'project' : 'session'
}

/** One `## `-headed notes entry; the text before the first heading has heading ''. */
interface NotesEntry {
  readonly heading: string
  readonly body: string
}

/** One byte window of the selected notes text. */
interface NotesPage {
  readonly bytes: number
  readonly offset: number
  readonly end: number
  readonly returned: number
  readonly hasMore: boolean
  readonly text: string
}

/** UTF-8 continuation byte (0b10xxxxxx): an offset landing on it splits a code point. */
function isUtf8Continuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80
}

/** Move a start offset forward to a code-point boundary. */
function utf8Start(buffer: Buffer, start: number): number {
  let index = start
  while (index < buffer.length && isUtf8Continuation(buffer[index])) index += 1
  return index
}

/** Move an end offset backward to a code-point boundary. */
function utf8End(buffer: Buffer, end: number): number {
  let index = Math.min(end, buffer.length)
  while (index > 0 && index < buffer.length && isUtf8Continuation(buffer[index])) index -= 1
  return index
}

/**
 * Resolve a byte window over the selected notes text. Both ends shrink to
 * UTF-8 code-point boundaries, and `limit` clamps to [256, 16384].
 * @param buffer - UTF-8 bytes of the selected text.
 * @param offsetArgument - Requested start byte offset.
 * @param limitArgument - Requested maximum byte count.
 * @returns The window plus the facts the metadata head reports.
 */
function notesPage(buffer: Buffer, offsetArgument: unknown, limitArgument: unknown): NotesPage {
  const bytes = buffer.length
  const requestedOffset = Math.floor(Number(offsetArgument))
  const requestedLimit = Math.floor(Number(limitArgument))
  const requestedStart = Number.isFinite(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0
  const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
    ? Math.min(Math.max(requestedLimit, 256), NOTES_PAGE_BYTES)
    : NOTES_PAGE_BYTES
  const start = Math.min(requestedStart, bytes)
  const begin = utf8Start(buffer, start)
  const end = Math.max(begin, utf8End(buffer, Math.min(begin + limit, bytes)))
  return { bytes, offset: begin, end, returned: end - begin, hasMore: end < bytes, text: buffer.subarray(begin, end).toString('utf8') }
}

/**
 * Split notes text into entries at line-start `## ` headings. The text before
 * the first heading is one entry whose heading is '' (omitted when blank).
 * @param content - Full notes text.
 * @returns Entries in file order.
 */
function notesEntries(content: string): NotesEntry[] {
  const starts: number[] = []
  const pattern = /^## /gm
  for (let match = pattern.exec(content); match !== null; match = pattern.exec(content)) starts.push(match.index)
  const entries: NotesEntry[] = []
  const preamble = content.slice(0, starts.at(0) ?? content.length).trim()
  if (preamble !== '') entries.push({ heading: '', body: preamble })
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i] ?? 0
    const lineEnd = content.indexOf('\n', start)
    const headEnd = lineEnd === -1 ? content.length : lineEnd
    entries.push({
      heading: content.slice(start + 3, headEnd).trim(),
      body: content.slice(headEnd, starts[i + 1] ?? content.length).trim(),
    })
  }
  return entries
}

/** Keep entries whose heading or body contains `query`, case-insensitively. */
function notesMatching(entries: NotesEntry[], query: string): NotesEntry[] {
  const needle = query.toLowerCase()
  return entries.filter(entry => entry.heading.toLowerCase().includes(needle) || entry.body.toLowerCase().includes(needle))
}

/** Re-serialize entries as `## heading` plus body, `\n\n`-joined with a trailing newline. */
function serializeNotes(entries: NotesEntry[]): string {
  if (entries.length === 0) return ''
  const blocks = entries.map(entry => (entry.heading === '' ? entry.body : `## ${entry.heading}\n\n${entry.body}`))
  return `${blocks.join('\n\n')}\n`
}

/**
 * Record the session's workspace in `active-session.json` so the notes API
 * can resolve the project-scope path. The runtime writes this during external
 * turns only; a DSH-native notes call is the other writer.
 */
async function recordActiveSession(identity: NotesFileIdentity, root: string): Promise<void> {
  if (identity.sessionId === '' || identity.cwd === undefined) return
  try {
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true, mode: 0o700 })
    await writeFile(
      join(sessionsRoot, 'active-session.json'),
      `${JSON.stringify({ sessionId: identity.sessionId, cwd: identity.cwd }, null, 2)}\n`,
      'utf8',
    )
  } catch {
    // The API falls back to envelope sources; a failed record is not fatal.
  }
}

/** Capacity warnings reserve one maximum read page before the hard ceiling. */
function capacityHint(bytes: number): string {
  return bytes >= NOTES_CAP_BYTES - NOTES_PAGE_BYTES
    ? '; compactRecommended=true: read all unfiltered pages in this scope, then compact with dsh_notes_write before appending more'
    : ''
}

async function appendEntry(path: string, entry: string, heading: string): Promise<string> {
  let existing = ''
  try {
    existing = await readFile(path, 'utf8')
  } catch {
    // First entry: the append creates the file.
  }
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16)
  const addition = `\n## ${stamp}${heading === '' ? '' : ` · ${heading}`}\n\n${entry}\n`
  const body = existing.trim() === ''
    ? `${addition.trimStart()}\n`
    : `${existing.trimEnd()}\n\n${addition.trimStart()}\n`
  if (Buffer.byteLength(body, 'utf8') > NOTES_CAP_BYTES) {
    return `the notes file is at its ${String(NOTES_CAP_BYTES)}-byte cap; compact-rewrite it with dsh_notes_write (read it first, keep goal/decisions/next steps, drop stale detail) instead of appending.`
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, body, 'utf8')
  return `entry appended (${String(Buffer.byteLength(entry, 'utf8'))} bytes); the file now holds ${String(Buffer.byteLength(body, 'utf8'))} of ${String(NOTES_CAP_BYTES)} bytes${capacityHint(Buffer.byteLength(body, 'utf8'))}`
}

/**
 * Register the three DSH-native notes tools. They mirror the federated MCP
 * server's `dsh_notes_read` / `dsh_notes_write` / `dsh_notes_append` with
 * the same `scope` parameter (session default, project shared per workspace).
 * @param ctx - plugin context with the `tools` service mounted.
 * @returns disposer that unregisters all three.
 */
export function registerNativeNotesTools(ctx: {
  readonly tools: { register(definition: {
    readonly name: string
    readonly description: string
    readonly parameters: Record<string, unknown>
    readonly output: {
      readonly schema: Record<string, unknown>
      readonly render: (args: unknown, value: unknown) => { readonly type: string; readonly text: string }[]
    }
    readonly execute: (args: unknown, exec: unknown) => Promise<unknown>
  }): () => void }
}, options?: {
  /** Federated root the notes files live under; defaults to the DSH home. */
  readonly federatedRoot?: string
}): () => void {
  const root = options?.federatedRoot ?? federatedRoot()
  const scopeParam = {
    type: 'string',
    enum: ['session', 'project'],
    description: '笔记范围：session（默认，当前会话）或 project（同工作区共享）/ Notes scope: session (default) or project.',
  }
  const textOutput = {
    schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    render: (_args: unknown, value: unknown): { type: string; text: string }[] =>
      [{ type: 'text', text: String((value as { text?: string })?.text ?? '') }],
  }

  const disposers: (() => void)[] = []

  disposers.push(ctx.tools.register({
    name: 'dsh_notes_read',
    description: '读取跨 Harness 共享笔记（目标、决策、进展、下一步）及元数据。scope="project" 读项目级笔记；按字节分页（offset/limit，limit 上限 16384），query 按 `## ` 条目过滤（不区分大小写的子串，标题或正文命中即保留）。 / Read shared cross-harness notes with metadata; scope "project" reads project-level notes; pages by byte offset/limit (max 16384) and filters whole `## ` entries by a case-insensitive substring query.',
    parameters: {
      type: 'object',
      properties: {
        scope: scopeParam,
        query: { type: 'string', description: '可选的不区分大小写子串；只返回标题或正文命中的 `## ` 条目 / Optional case-insensitive substring; keeps only `## ` entries whose heading or body matches.' },
        offset: { type: 'number', description: '起始字节偏移（默认 0）/ Byte offset to read from (default 0).' },
        limit: { type: 'number', description: '单次返回的最大字节数（默认 16384，clamp 到 256–16384）/ Maximum bytes to return (default 16384, clamped to 256–16384).' },
      },
      required: [],
    },
    output: textOutput,
    execute: async (args, exec) => {
      const identity = identityOf(exec as never)
      if (identity.sessionId === '') return { text: 'no session is on screen; notes are unavailable' }
      void recordActiveSession(identity, root)
      const input = (args ?? {}) as { readonly scope?: unknown; readonly query?: unknown; readonly offset?: unknown; readonly limit?: unknown }
      const scope = scopeOf(input)
      const path = notesFile(identity, scope, root)
      try {
        const stats = await stat(path)
        const content = await readFile(path, 'utf8')
        const query = typeof input.query === 'string' && input.query !== '' ? input.query : undefined
        let selected = content
        let matched = 0
        if (query !== undefined) {
          const hits = notesMatching(notesEntries(content), query)
          matched = hits.length
          selected = serializeNotes(hits)
        }
        const page = notesPage(Buffer.from(selected, 'utf8'), input.offset, input.limit)
        const facts = {
          fileBytes: Buffer.byteLength(content, 'utf8'),
          nextOffset: page.end,
          compactRecommended: Buffer.byteLength(content, 'utf8') >= NOTES_CAP_BYTES - NOTES_PAGE_BYTES,
          bytes: page.bytes,
          offset: page.offset,
          returned: page.returned,
          hasMore: page.hasMore,
          cap: NOTES_CAP_BYTES,
          updatedAt: stats.mtime.toISOString(),
          scope,
          ...(query === undefined ? {} : { query, matched }),
        }
        const lines = [JSON.stringify(facts), '']
        if (content.trim() === '') lines.push('(the notes file is empty)')
        else if (query !== undefined && matched === 0) lines.push(`(no entries match ${JSON.stringify(query)})`)
        else if (page.text !== '') lines.push(page.text)
        if (page.hasMore) lines.push('', `[page ended at byte ${String(page.end)} of ${String(page.bytes)} — continue with offset ${String(page.end)}]`)
        else if (page.offset >= page.bytes && page.bytes > 0) lines.push('', '(the offset is past the end — start over at 0)')
        return { text: lines.join('\n') }
      } catch {
        return { text: '(no notes exist yet — append the first entry with dsh_notes_append or write a full version with dsh_notes_write)' }
      }
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'dsh_notes_write',
    description: '整份重写共享笔记。上限 64 KiB；重写前先 dsh_notes_read。scope="project" 仅写已核验的长期事实，不写任务流水账。 / Replace the shared notes with your full updated version; read before rewriting. scope "project" for project-level.',
    parameters: {
      type: 'object',
      properties: { content: { type: 'string', description: '完整的新版笔记内容 / Full replacement content.' }, scope: scopeParam },
      required: ['content'],
    },
    output: textOutput,
    execute: async (args, exec) => {
      const identity = identityOf(exec as never)
      if (identity.sessionId === '') return { text: 'no session is on screen; notes are unavailable' }
      void recordActiveSession(identity, root)
      const raw = String((args as { content?: unknown })?.content ?? '')
      const content = raw.endsWith('\n') ? raw : `${raw}\n`
      if (content.trim() === '') return { text: 'refusing to write empty notes; pass the full updated content' }
      if (Buffer.byteLength(content, 'utf8') > NOTES_CAP_BYTES) {
        return { text: `the notes file is capped at ${String(NOTES_CAP_BYTES)} bytes; your write was ${String(Buffer.byteLength(content, 'utf8'))} bytes. Rewrite compactly.` }
      }
      const path = notesFile(identity, scopeOf(args), root)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const tmp = join(dirname(path), `.notes-${randomUUID()}.tmp`)
      await writeFile(tmp, content.endsWith('\n') ? content : `${content}\n`, 'utf8')
      const { rename } = await import('node:fs/promises')
      await rename(tmp, path)
      return { text: `notes updated (${String(Buffer.byteLength(content, 'utf8'))} bytes of ${String(NOTES_CAP_BYTES)} cap)${capacityHint(Buffer.byteLength(content, 'utf8'))}` }
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'dsh_notes_append',
    description: '向共享笔记追加一条带时间戳的条目。跨会话的长期事实/决策写项目笔记（scope=project），当前会话进展写会话笔记。 / Append a timestamped entry; durable cross-session facts go to project notes (scope=project).',
    parameters: {
      type: 'object',
      properties: {
        entry: { type: 'string', description: '要追加的条目内容 / Entry text.' },
        heading: { type: 'string', description: '可选的小节标题 / Optional heading.' },
        scope: scopeParam,
      },
      required: ['entry'],
    },
    output: textOutput,
    execute: async (args, exec) => {
      const identity = identityOf(exec as never)
      if (identity.sessionId === '') return { text: 'no session is on screen; notes are unavailable' }
      void recordActiveSession(identity, root)
      const entry = String((args as { entry?: unknown })?.entry ?? '').trim()
      if (entry === '') return { text: 'refusing to append an empty entry; pass the entry text' }
      const heading = String((args as { heading?: unknown })?.heading ?? '').trim()
      const path = notesFile(identity, scopeOf(args), root)
      const result = await appendEntry(path, entry, heading)
      return { text: result }
    },
  }))

  return () => { for (const dispose of disposers) dispose() }
}
