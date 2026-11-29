import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerNativeNotesTools } from '../src/native-notes-tools.ts'

interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: { readonly properties?: Record<string, unknown> }
  readonly execute: (args: unknown, exec: unknown) => Promise<unknown>
}

interface NotesMeta {
  readonly bytes: number
  readonly offset: number
  readonly returned: number
  readonly hasMore: boolean
  readonly cap: number
  readonly updatedAt: string
  readonly scope: string
  readonly query?: string
  readonly matched?: number
}

const SESSION_ID = 'session-x'
const CWD = '/tmp/native-notes-workspace'

/** An exec envelope shaped like the one the tool registry passes to a tool. */
const EXEC = { agent: { session: { id: SESSION_ID, header: { cwd: CWD } } } }

/** Register the notes tools against a recording context and return the read tool. */
function readTool(): ToolDefinition {
  const captured: ToolDefinition[] = []
  registerNativeNotesTools({
    tools: {
      register(definition) {
        captured.push(definition as ToolDefinition)
        return () => {}
      },
    },
  })
  const tool = captured.find(candidate => candidate.name === 'dsh_notes_read')
  if (tool === undefined) throw new Error('dsh_notes_read was not registered')
  return tool
}

function sessionNotesPath(home: string): string {
  return join(home, 'federated-harness', 'sessions', encodeURIComponent(SESSION_ID), 'notes.md')
}

/** Run the read tool and return its text output. */
async function read(exec: unknown, args: Record<string, unknown> = {}): Promise<string> {
  const result = await readTool().execute(args, exec) as { text?: string }
  return result.text ?? ''
}

/** Split a notes-read reply into its JSON metadata head and the page body. */
function readReply(text: string): { meta: NotesMeta; body: string } {
  const headEnd = text.indexOf('\n\n')
  const meta = JSON.parse(headEnd < 0 ? text : text.slice(0, headEnd)) as NotesMeta
  let body = headEnd < 0 ? '' : text.slice(headEnd + 2)
  const marker = body.lastIndexOf('\n\n[')
  if (marker >= 0) body = body.slice(0, marker)
  return { meta, body }
}

/** Page through the notes until hasMore is false, accumulating page bodies. */
async function readAllPages(exec: unknown, args: Record<string, unknown>, limit: number): Promise<{ bodies: string[]; meta: NotesMeta }> {
  const bodies: string[] = []
  let offset = 0
  for (let page = 0; page < 64; page += 1) {
    const text = await read(exec, { ...args, offset, limit })
    const { meta, body } = readReply(text)
    bodies.push(body)
    if (!meta.hasMore) return { bodies, meta }
    offset = meta.offset + meta.returned
  }
  throw new Error('notes read never reached the end')
}

describe('dsh_notes_read (native)', () => {
  let home = ''
  const previousHome = process.env.DSH_HOME

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'fh-native-notes-'))
    process.env.DSH_HOME = home
  })

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  })

  it('records the active session with a handoff directory the static MCP server can use', async () => {
    const sessions = join(home, 'federated-harness', 'sessions')
    const record = join(sessions, 'active-session.json')
    const settled = async (expected: string) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const text = await readFile(record, 'utf8').catch(() => '')
        if (text.includes(expected)) return JSON.parse(text) as Record<string, unknown>
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      throw new Error('active-session record was not written')
    }
    await read(EXEC)
    expect(await settled(CWD)).toEqual({ sessionId: SESSION_ID, cwd: CWD, handoffDir: join(sessions, encodeURIComponent(SESSION_ID)) })
    await writeFile(record, JSON.stringify({ sessionId: SESSION_ID, handoffDir: '/custom/handoff' }))
    await read(EXEC)
    expect(await settled(CWD)).toEqual({ sessionId: SESSION_ID, cwd: CWD, handoffDir: '/custom/handoff' })
  })

  it('filters entries by a case-insensitive query', async () => {
    const path = sessionNotesPath(home)
    await mkdir(join(path, '..'), { recursive: true, mode: 0o700 })
    await writeFile(path, [
      '## 2026-01-01 10:00 · 开题',
      '',
      '目标：接入 Command Code。',
      '',
      '## 2026-01-02 11:00 · 后端',
      '',
      '协议分派已完成。',
      '',
    ].join('\n'), 'utf8')

    const text = await read(EXEC, { query: 'command code' })
    const { meta, body } = readReply(text)
    expect(meta).toMatchObject({ query: 'command code', matched: 1, scope: 'session' })
    expect(body).toBe('## 2026-01-01 10:00 · 开题\n\n目标：接入 Command Code。\n')
    expect(text).not.toContain('协议分派已完成。')

    const miss = await read(EXEC, { query: 'nothing here' })
    expect(miss).toContain('(no entries match "nothing here")')
    expect(readReply(miss).meta).toMatchObject({
      query: 'nothing here', matched: 0, bytes: 0, returned: 0, hasMore: false,
    })
  })

  it('pages the notes and reassembles them from the reported offsets', async () => {
    const path = sessionNotesPath(home)
    await mkdir(join(path, '..'), { recursive: true, mode: 0o700 })
    const content = `# notes\n\n${'x'.repeat(1200)}\n`
    await writeFile(path, content, 'utf8')

    const { bodies, meta } = await readAllPages(EXEC, {}, 400)
    expect(bodies.length).toBeGreaterThan(1)
    expect(bodies.join('')).toBe(content)
    expect(meta).toMatchObject({
      bytes: Buffer.byteLength(content, 'utf8'),
      hasMore: false,
      cap: 65_536,
      scope: 'session',
    })
    expect(typeof meta.updatedAt).toBe('string')
  })

  it('reports an offset past the end of the notes', async () => {
    const path = sessionNotesPath(home)
    await mkdir(join(path, '..'), { recursive: true, mode: 0o700 })
    await writeFile(path, `## entry\n\n${'y'.repeat(200)}\n`, 'utf8')
    const text = await read(EXEC, { offset: 10_000 })
    expect(text).toContain('(the offset is past the end — start over at 0)')
    expect(readReply(text).meta.hasMore).toBe(false)
  })

  it('never splits a multi-byte character across pages', async () => {
    const path = sessionNotesPath(home)
    await mkdir(join(path, '..'), { recursive: true, mode: 0o700 })
    const content = `## 中文条目\n\n${'汉字'.repeat(400)}\n`
    await writeFile(path, content, 'utf8')

    const { bodies, meta } = await readAllPages(EXEC, {}, 256)
    expect(bodies.length).toBeGreaterThan(1)
    for (const body of bodies) expect(body).not.toContain('\uFFFD')
    expect(bodies.join('')).toBe(content)
    expect(meta.bytes).toBe(Buffer.byteLength(content, 'utf8'))
  })

  it('keeps the empty-file and missing-file messages', async () => {
    const path = sessionNotesPath(home)
    await mkdir(join(path, '..'), { recursive: true, mode: 0o700 })
    await writeFile(path, '', 'utf8')
    expect(await read(EXEC)).toContain('(the notes file is empty)')
    await rm(path, { force: true })
    expect(await read(EXEC)).toContain('(no notes exist yet')
  })
})
