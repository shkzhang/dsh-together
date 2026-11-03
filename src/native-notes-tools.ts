/**
 * DSH-native notes tools: the same session/project notes the federated MCP
 * server exposes to external harnesses, registered through `ctx.tools` so a
 * DSH-native turn can maintain them too. The file layout and 64 KiB cap are
 * shared with the MCP path — both routes read and write the same `notes.md`
 * files under `~/.dsh/federated-harness/`.
 *
 * @module dsh-federated-harness/native-notes-tools
 */
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Shared byte ceiling with the MCP server's notes tools. */
const NOTES_CAP_BYTES = 64 * 1024

interface NotesFileIdentity {
  readonly sessionId: string
  readonly cwd: string | undefined
}

function notesFile(identity: NotesFileIdentity, scope: string): string {
  const root = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'federated-harness')
  return scope === 'project' && identity.cwd !== undefined && identity.cwd !== ''
    ? join(root, 'projects', encodeURIComponent(identity.cwd), 'notes.md')
    : join(root, 'sessions', encodeURIComponent(identity.sessionId), 'notes.md')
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

/**
 * Record the session's workspace in `active-session.json` so the notes API
 * can resolve the project-scope path. The runtime writes this during external
 * turns only; a DSH-native notes call is the other writer.
 */
async function recordActiveSession(identity: NotesFileIdentity): Promise<void> {
  if (identity.sessionId === '' || identity.cwd === undefined) return
  try {
    const root = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'federated-harness', 'sessions')
    await mkdir(root, { recursive: true, mode: 0o700 })
    await writeFile(
      join(root, 'active-session.json'),
      `${JSON.stringify({ sessionId: identity.sessionId, cwd: identity.cwd }, null, 2)}\n`,
      'utf8',
    )
  } catch {
    // The API falls back to envelope sources; a failed record is not fatal.
  }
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
  const existingBytes = Buffer.byteLength(existing, 'utf8')
  const additionBytes = Buffer.byteLength(addition, 'utf8')
  if (existingBytes + additionBytes > NOTES_CAP_BYTES) {
    return `the notes file is at its ${String(NOTES_CAP_BYTES)}-byte cap; compact-rewrite it with dsh_notes_write (read it first, keep goal/decisions/next steps, drop stale detail) instead of appending.`
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const body = existing.trim() === ''
    ? `${addition.trimStart()}\n`
    : `${existing.trimEnd()}\n\n${addition.trimStart()}\n`
  await writeFile(path, body, 'utf8')
  return `entry appended (${String(Buffer.byteLength(entry, 'utf8'))} bytes); the file now holds ${String(Buffer.byteLength(body, 'utf8'))} of ${String(NOTES_CAP_BYTES)} bytes`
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
}): () => void {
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
    description: '读取跨 Harness 共享笔记（目标、决策、进展、下一步）及元数据。scope="project" 读项目级笔记。 / Read shared cross-harness notes with metadata; scope "project" reads project-level notes.',
    parameters: { type: 'object', properties: { scope: scopeParam }, required: [] },
    output: textOutput,
    execute: async (args, exec) => {
      const identity = identityOf(exec as never)
      if (identity.sessionId === '') return { text: 'no session is on screen; notes are unavailable' }
      void recordActiveSession(identity)
      const path = notesFile(identity, scopeOf(args))
      try {
        const stats = await stat(path)
        const content = await readFile(path, 'utf8')
        const facts = { bytes: Buffer.byteLength(content, 'utf8'), cap: NOTES_CAP_BYTES, updatedAt: stats.mtime.toISOString() }
        return { text: `${JSON.stringify(facts)}\n\n${content.trim() === '' ? '(the notes file is empty)' : content}` }
      } catch {
        return { text: '(no notes exist yet — append the first entry with dsh_notes_append or write a full version with dsh_notes_write)' }
      }
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'dsh_notes_write',
    description: '整份重写共享笔记。上限 64 KiB；重写前先 dsh_notes_read。scope="project" 写项目级笔记。 / Replace the shared notes with your full updated version; read before rewriting. scope "project" for project-level.',
    parameters: {
      type: 'object',
      properties: { content: { type: 'string', description: '完整的新版笔记内容 / Full replacement content.' }, scope: scopeParam },
      required: ['content'],
    },
    output: textOutput,
    execute: async (args, exec) => {
      const identity = identityOf(exec as never)
      if (identity.sessionId === '') return { text: 'no session is on screen; notes are unavailable' }
      void recordActiveSession(identity)
      const content = String((args as { content?: unknown })?.content ?? '')
      if (content.trim() === '') return { text: 'refusing to write empty notes; pass the full updated content' }
      if (Buffer.byteLength(content, 'utf8') > NOTES_CAP_BYTES) {
        return { text: `the notes file is capped at ${String(NOTES_CAP_BYTES)} bytes; your write was ${String(Buffer.byteLength(content, 'utf8'))} bytes. Rewrite compactly.` }
      }
      const path = notesFile(identity, scopeOf(args))
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const tmp = join(dirname(path), '.notes.tmp')
      await writeFile(tmp, content.endsWith('\n') ? content : `${content}\n`, 'utf8')
      const { rename } = await import('node:fs/promises')
      await rename(tmp, path)
      return { text: `notes updated (${String(Buffer.byteLength(content, 'utf8'))} bytes of ${String(NOTES_CAP_BYTES)} cap)` }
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
      void recordActiveSession(identity)
      const entry = String((args as { entry?: unknown })?.entry ?? '').trim()
      if (entry === '') return { text: 'refusing to append an empty entry; pass the entry text' }
      const heading = String((args as { heading?: unknown })?.heading ?? '').trim()
      const path = notesFile(identity, scopeOf(args))
      const result = await appendEntry(path, entry, heading)
      return { text: result }
    },
  }))

  return () => { for (const dispose of disposers) dispose() }
}
