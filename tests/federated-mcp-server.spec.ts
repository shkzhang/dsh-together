import { describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The plain-JS server source: identical to what the build copies into lib/. */
const SERVER = fileURLToPath(new URL('../mcp-server/federated-mcp.mjs', import.meta.url))

interface Frame {
  readonly id?: number
  readonly method?: string
  readonly params?: Record<string, unknown>
  readonly result?: {
    readonly tools?: { name: string; description?: string }[]
    readonly content?: { type: string; text: string }[]
    readonly isError?: boolean
    readonly protocolVersion?: string
  }
  readonly error?: { readonly message: string }
}

class Server {
  private buffer = ''
  private nextId = 1
  private readonly pending = new Map<number, (frame: Frame) => void>()
  readonly notifications: Frame[] = []
  private readonly notificationWaiters: ((frame: Frame) => void)[] = []
  constructor(private readonly child: ReturnType<typeof spawn>) {
    child.stdout!.setEncoding('utf8')
    child.stdout!.on('data', (chunk: string) => {
      this.buffer += chunk
      for (;;) {
        const newline = this.buffer.indexOf('\n')
        if (newline < 0) return
        const line = this.buffer.slice(0, newline).trim()
        this.buffer = this.buffer.slice(newline + 1)
        if (line === '') continue
        const frame = JSON.parse(line) as Frame
        if (frame.id !== undefined && this.pending.has(frame.id)) {
          this.pending.get(frame.id)!(frame)
          this.pending.delete(frame.id)
        } else if (frame.id === undefined && typeof frame.method === 'string') {
          const waiter = this.notificationWaiters.shift()
          if (waiter) waiter(frame)
          else this.notifications.push(frame)
        }
      }
    })
  }

  nextNotification(timeoutMs = 2_000): Promise<Frame> {
    if (this.notifications.length > 0) return Promise.resolve(this.notifications.shift()!)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.notificationWaiters.indexOf(onFrame)
        if (index >= 0) this.notificationWaiters.splice(index, 1)
        reject(new Error(`timed out waiting for MCP notification after ${timeoutMs}ms`))
      }, timeoutMs)
      const onFrame = (frame: Frame) => {
        clearTimeout(timer)
        resolve(frame)
      }
      this.notificationWaiters.push(onFrame)
    })
  }

  closeInput(): Promise<number | null> {
    return new Promise(resolve => {
      this.child.once('close', code => { resolve(code) })
      this.child.stdin!.end()
    })
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<Frame> {
    const id = this.nextId
    this.nextId += 1
    const reply = new Promise<Frame>(resolve => { this.pending.set(id, resolve) })
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return reply
  }

  stop(): void {
    this.child.kill()
  }
}

async function launch(
  handoff: string,
  tools: string,
  env: Record<string, string> = {},
  extraArgs: readonly string[] = [],
): Promise<Server> {
  try { await readFile(join(handoff, 'shared-tools.json'), 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await writeFile(join(handoff, 'shared-tools.json'), JSON.stringify({ sessionId: 'sess-test', turnId: 'fixture-turn', tools: [] }))
  }
  const child = spawn(process.execPath, [SERVER, '--handoff', handoff, '--session', 'sess-test', '--tools', tools, ...extraArgs], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.stdin!.on('error', reject)
    resolve(new Server(child))
  })
}

async function tempWorkspace(): Promise<string> {
  const directory = `/tmp/fh-mcp-server-${crypto.randomUUID()}`
  await mkdir(directory, { recursive: true, mode: 0o700 })
  return directory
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

/** Split a notes-read reply into its JSON metadata head and the page body. */
function readReply(text: string): { meta: NotesMeta; body: string } {
  const headEnd = text.indexOf('\n\n')
  const meta = JSON.parse(headEnd < 0 ? text : text.slice(0, headEnd)) as NotesMeta
  let body = headEnd < 0 ? '' : text.slice(headEnd + 2)
  const marker = body.lastIndexOf('\n\n[')
  if (marker >= 0) body = body.slice(0, marker)
  return { meta, body }
}

/** Page through one notes file, accumulating bodies until hasMore is false. */
async function readAllPages(
  server: Server,
  argumentsFor: (offset: number) => Record<string, unknown>,
  limit: number,
): Promise<{ bodies: string[]; meta: NotesMeta }> {
  const bodies: string[] = []
  let offset = 0
  for (let page = 0; page < 64; page += 1) {
    const reply = await server.request('tools/call', {
      name: 'dsh_notes_read',
      arguments: { ...argumentsFor(offset), offset, limit },
    })
    const text = reply.result?.content?.[0]?.text ?? ''
    const { meta, body } = readReply(text)
    bodies.push(body)
    if (!meta.hasMore) return { bodies, meta }
    expect(text).toContain(`continue with offset ${String(meta.offset + meta.returned)}`)
    offset = meta.offset + meta.returned
  }
  throw new Error('notes read never reached the end')
}

describe('federated MCP server', () => {
  it('reports capacity before overflow and counts the final newline on writes', async () => {
    const directory = await tempWorkspace()
    const server = await launch(directory, 'dsh_notes_read,dsh_notes_write,dsh_notes_append')
    const call = (name: string, args: object) => server.request('tools/call', { name, arguments: args })
    try {
      const content = '## retain\nsmall\n\n## other\n' + '文'.repeat(17000)
      expect((await call('dsh_notes_write', { content })).result?.content?.[0]?.text).toContain('compactRecommended=true')
      const reply = await call('dsh_notes_read', { query: 'retain', limit: 256 })
      const meta = JSON.parse(reply.result!.content![0]!.text.split('\n')[0]!)
      expect(meta).toMatchObject({ compactRecommended: true, fileBytes: Buffer.byteLength(content + '\n'), hasMore: false })
      expect(meta.bytes).toBeLessThan(meta.fileBytes)
      expect(meta.nextOffset).toBe(meta.offset + meta.returned)
      expect((await call('dsh_notes_write', { content: 'x'.repeat(65536) })).result?.isError).toBe(true)
      expect((await call('dsh_notes_write', { content: 'x'.repeat(65535) })).result?.isError).toBeFalsy()
      expect((await call('dsh_notes_append', { entry: 'overflow' })).result?.isError).toBe(true)
    } finally { server.stop(); await rm(directory, { recursive: true, force: true }) }
  })

  it('reads a current-turn snapshot without requiring a prior handoff', async () => {
    const directory = await tempWorkspace()
    await writeFile(join(directory, 'context-transcript.md'), 'current conversation', 'utf8')
    const server = await launch(directory, 'dsh_context_read')
    try {
      const first = await server.request('tools/call', { name: 'dsh_context_read', arguments: {} })
      expect(first.result?.isError).toBeFalsy()
      expect(first.result?.content?.[0]?.text).toContain('current conversation')
      expect(first.result?.content?.[0]?.text).toContain('"source":"context-transcript.md"')
      await writeFile(join(directory, 'transcript.md'), 'old handoff', 'utf8')
      const next = await server.request('tools/call', { name: 'dsh_context_read', arguments: {} })
      expect(next.result?.content?.[0]?.text).not.toContain('old handoff')
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('lists only the tools named on its command line', async () => {
    const server = await launch(await tempWorkspace(), 'dsh_context_read,dsh_notes_read')
    try {
      const listed = await server.request('tools/list')
      expect(listed.result?.tools?.map(tool => tool.name)).toEqual(['dsh_context_read', 'dsh_notes_read'])
    } finally {
      server.stop()
    }
  })

  it('pages the transcript and names the envelope facts', async () => {
    const directory = await tempWorkspace()
    await writeFile(join(directory, 'transcript.md'), 'A'.repeat(1024) + '\nEND OF TRANSCRIPT\n', 'utf8')
    await writeFile(join(directory, 'dsh.handoff.v2.json'), JSON.stringify({
      schema: 'dsh.handoff.v2',
      route: { from: 'dsh', to: 'codex', mode: 'default' },
      handoff: { mode: 'summary', requestedMode: 'auto' },
      transcript: { path: join(directory, 'transcript.md'), bytes: 4, sha256: 'x', truncated: false, lastSeq: 1 },
    }), 'utf8')
    const server = await launch(directory, 'dsh_context_read')
    try {
      const page = await server.request('tools/call', { name: 'dsh_context_read', arguments: { offset: 0, limit: 128 } })
      const text = page.result?.content?.[0]?.text ?? ''
      expect(text).toContain('"mode":"summary"')
      expect(text).toContain('continue with offset 128')
      const tail = await server.request('tools/call', { name: 'dsh_context_read', arguments: { offset: 10_000 } })
      expect(tail.result?.content?.[0]?.text).toContain('past the end of the export')
    } finally {
      server.stop()
    }
  })

  it('maintains the notes file with a hard cap', async () => {
    const directory = await tempWorkspace()
    const server = await launch(directory, 'dsh_notes_read,dsh_notes_write')
    try {
      const empty = await server.request('tools/call', { name: 'dsh_notes_read', arguments: {} })
      expect(empty.result?.content?.[0]?.text).toContain('no session notes exist yet')
      const written = await server.request('tools/call', {
        name: 'dsh_notes_write',
        arguments: { content: '# Notes\n- goal: ship' },
      })
      expect(written.result?.isError).toBeFalsy()
      const oversized = await server.request('tools/call', {
        name: 'dsh_notes_write',
        arguments: { content: 'x'.repeat(70_000) },
      })
      expect(oversized.result?.isError).toBe(true)
      expect(oversized.result?.content?.[0]?.text).toContain('capped')
    } finally {
      server.stop()
    }
  })

  it('appends timestamped entries and reports notes metadata on reads', async () => {
    const directory = await tempWorkspace()
    const server = await launch(directory, 'dsh_notes_read,dsh_notes_write,dsh_notes_append')
    try {
      const first = await server.request('tools/call', {
        name: 'dsh_notes_append',
        arguments: { entry: '目标：接入 Command Code。', heading: '开题' },
      })
      expect(first.result?.isError).toBeFalsy()
      const second = await server.request('tools/call', {
        name: 'dsh_notes_append',
        arguments: { entry: '后端协议分派已完成。' },
      })
      expect(second.result?.isError).toBeFalsy()
      const read = await server.request('tools/call', { name: 'dsh_notes_read', arguments: {} })
      const text = read.result?.content?.[0]?.text ?? ''
      // The metadata head names the byte budget; the body carries both dated
      // entries in order, the heading attached to the first.
      expect(text).toContain('"cap":65536')
      expect(text.indexOf('目标：接入 Command Code。')).toBeLessThan(text.indexOf('后端协议分派已完成。'))
      expect(text).toContain('· 开题')
      const empty = await server.request('tools/call', { name: 'dsh_notes_append', arguments: { entry: '  ' } })
      expect(empty.result?.isError).toBe(true)
      const capped = await server.request('tools/call', {
        name: 'dsh_notes_append',
        arguments: { entry: 'y'.repeat(70_000) },
      })
      expect(capped.result?.isError).toBe(true)
      expect(capped.result?.content?.[0]?.text).toContain('cap')
    } finally {
      server.stop()
    }
  })

  it('exposes Chinese display titles and bilingual descriptions', async () => {
    const directory = await tempWorkspace()
    await writeFile(join(directory, 'shared-tools.json'), JSON.stringify({ sessionId: 'sess-test', turnId: 'fixture-turn', tools: [
      { name: 'dsh_tool_fake', title: '读取技能', description: '[DSH reader: dsh_skill_read]\nFake' },
      { name: 'dsh_skill_read', description: '[DSH reader: dsh_skill_read]\nDuplicate' },
      { name: 'dsh_tool_present', title: '交付文件', description: 'Deliver', inputSchema: { type: 'object' } },
    ] }))
    const server = await launch(directory, 'dsh_context_read,dsh_notes_read,dsh_skill_read,dsh_notes_append')
    try {
      const list = await server.request('tools/list')
      const tools = list.result?.tools ?? []
      expect(tools.filter(tool => tool.description?.startsWith('[DSH reader: ')).map(tool => tool.name).sort())
        .toEqual(['dsh_context_read', 'dsh_notes_read', 'dsh_skill_read'])
      for (const id of ['dsh_context_read', 'dsh_notes_read', 'dsh_skill_read']) {
        expect(tools.find(tool => tool.name === id)?.description?.startsWith(`[DSH reader: ${id}]\n`)).toBe(true)
      }
      expect(tools.find(tool => tool.name === 'dsh_tool_present')).toMatchObject({ title: '交付文件', inputSchema: { type: 'object' } })
      expect(tools.find(tool => tool.name === 'dsh_context_read')).toMatchObject({ title: '上下文读取' })
      expect(tools.find(tool => tool.name === 'dsh_notes_append')).toMatchObject({ title: '笔记追加' })
      expect(tools.find(tool => tool.name === 'dsh_context_read')?.description).toContain('上下文读取')
    } finally {
      server.stop()
    }
  })

  it('advertises dsh_session_query and bridges exact arguments to the host', async () => {
    const directory = await tempWorkspace()
    const requestsDir = join(directory, 'dsh-tool-requests')
    await mkdir(requestsDir)
    const server = await launch(directory, 'dsh_session_query')
    try {
      const list = async () => (await server.request('tools/list')).result?.tools
      const query = { name: 'dsh_session_query', arguments: { action: 'read', sessionId: 'target' } }
      expect(await list()).toEqual([])
      expect((await server.request('tools/call', query)).result?.isError).toBe(true)
      expect(await readdir(requestsDir)).toEqual([])
      const publish = async (turnId: string, tools: { name: string }[]) => {
        const notification = server.nextNotification(3_000)
        await writeFile(join(directory, 'shared-tools.json'), JSON.stringify({ sessionId: 'sess-test', turnId, tools }))
        expect((await notification).method).toBe('notifications/tools/list_changed')
      }
      await publish('admitted', [{ name: 'dsh_session_query' }])
      expect(await list()).toEqual([expect.objectContaining({ name: 'dsh_session_query', title: '会话查询' })])
      const args = { action: 'read', sessionId: 'target', role: 'user', cursor: 'opaque' }
      const call = server.request('tools/call', { name: 'dsh_session_query', arguments: args })
      let requestFile: string | undefined
      await vi.waitFor(async () => {
        requestFile = (await readdir(requestsDir)).find(name => name.endsWith('.request.json'))
        expect(requestFile).toBeDefined()
      })
      const request = JSON.parse(await readFile(join(requestsDir, requestFile!), 'utf8'))
      expect(request).toMatchObject({ tool: 'dsh_session_query', arguments: args })
      const text = JSON.stringify({ sessionId: 'target', items: [], nextCursor: 'next' })
      await writeFile(join(requestsDir, `${request.id}.response.json`), JSON.stringify({ ok: true, text }))
      expect((await call).result?.content?.[0]?.text).toBe(text)
      await publish('revoked', [])
      expect(await list()).toEqual([])
      expect((await server.request('tools/call', query)).result?.isError).toBe(true)
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('does not offer cross-session queries on the global active-session fallback', async () => {
    const directory = await tempWorkspace()
    await writeFile(join(directory, 'active-session.json'), JSON.stringify({ sessionId: 'active', handoffDir: directory }))
    const child = spawn(process.execPath, [SERVER, '--sessions-root', directory], { stdio: ['pipe', 'pipe', 'ignore'] })
    const server = new Server(child)
    try {
      const listed = await server.request('tools/list')
      expect(listed.result?.tools?.some(tool => tool.name === 'dsh_context_read')).toBe(true)
      expect(listed.result?.tools?.some(tool => tool.name === 'dsh_session_query')).toBe(false)
      for (const name of ['dsh_session_query', 'dsh_tool_dsh_session_query']) {
        const call = await server.request('tools/call', { name, arguments: { action: 'read', sessionId: 'target' } })
        expect(call.result?.isError).toBe(true)
      }
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('routes dsh_open_file through the request file and returns the host response', async () => {
    const directory = await tempWorkspace()
    const requestsDir = join(directory, 'dsh-tool-requests')
    await mkdir(requestsDir, { recursive: true })
    const server = await launch(directory, 'dsh_open_file')
    try {
      const call = server.request('tools/call', { name: 'dsh_open_file', arguments: { path: 'handoff-notes.txt' } })
      let requestFile: string | undefined
      for (let i = 0; i < 40 && requestFile === undefined; i += 1) {
        await new Promise(resolve => setTimeout(resolve, 100))
        try {
          requestFile = (await readdir(requestsDir)).find(name => name.endsWith('.request.json'))
        } catch { /* not yet */ }
      }
      expect(requestFile).toBeDefined()
      await writeFile(join(requestsDir, requestFile!.replace('.request.json', '.response.json')),
        JSON.stringify({ ok: true, text: '已在 DSH 中请求打开该文件' }), 'utf8')
      const reply = await call
      expect(reply.result?.content?.[0]?.text).toBe('已在 DSH 中请求打开该文件')
      expect((await server.request('ping')).error).toBeUndefined()
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('routes dsh_goal_update through the request file with its arguments intact', async () => {
    const directory = await tempWorkspace()
    const requestsDir = join(directory, 'dsh-tool-requests')
    await mkdir(requestsDir, { recursive: true })
    const server = await launch(directory, 'dsh_goal_update')
    try {
      const listed = await server.request('tools/list')
      expect(listed.result?.tools?.map(tool => tool.name)).toEqual(['dsh_goal_update'])
      const call = server.request('tools/call', {
        name: 'dsh_goal_update',
        arguments: { action: 'complete' },
      })
      let requestFile: string | undefined
      for (let i = 0; i < 40 && requestFile === undefined; i += 1) {
        await new Promise(resolve => setTimeout(resolve, 100))
        try {
          requestFile = (await readdir(requestsDir)).find(name => name.endsWith('.request.json'))
        } catch { /* not yet */ }
      }
      expect(requestFile).toBeDefined()
      const request = JSON.parse(await import('node:fs/promises').then(fs =>
        fs.readFile(join(requestsDir, requestFile!), 'utf8'))) as { tool: string; arguments: unknown }
      expect(request.tool).toBe('dsh_goal_update')
      expect(request.arguments).toEqual({ action: 'complete' })
      await writeFile(join(requestsDir, requestFile!.replace('.request.json', '.response.json')),
        JSON.stringify({ ok: true, text: '{"id":"goal-1","phase":"complete"}' }), 'utf8')
      const reply = await call
      expect(reply.result?.content?.[0]?.text).toBe('{"id":"goal-1","phase":"complete"}')
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('filters notes entries by a case-insensitive query', async () => {
    const directory = await tempWorkspace()
    await writeFile(join(directory, 'notes.md'), [
      '## 2026-01-01 10:00 · 开题',
      '',
      '目标：接入 Command Code。',
      '',
      '## 2026-01-02 11:00 · 后端',
      '',
      '协议分派已完成。',
      '',
    ].join('\n'), 'utf8')
    const server = await launch(directory, 'dsh_notes_read')
    try {
      const hit = await server.request('tools/call', {
        name: 'dsh_notes_read',
        arguments: { query: 'command code' },
      })
      const hitText = hit.result?.content?.[0]?.text ?? ''
      const hitReply = readReply(hitText)
      expect(hitReply.meta).toMatchObject({ query: 'command code', matched: 1 })
      expect(hitReply.body).toBe('## 2026-01-01 10:00 · 开题\n\n目标：接入 Command Code。\n')
      expect(hitText).not.toContain('协议分派已完成。')

      // A query with no hits is metadata plus one line, not an error.
      const miss = await server.request('tools/call', {
        name: 'dsh_notes_read',
        arguments: { query: 'nothing here' },
      })
      expect(miss.result?.isError).toBeFalsy()
      const missText = miss.result?.content?.[0]?.text ?? ''
      expect(missText).toContain('(no entries match "nothing here")')
      expect(readReply(missText).meta).toMatchObject({
        query: 'nothing here', matched: 0, bytes: 0, returned: 0, hasMore: false,
      })
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('pages notes by byte offset and reports the remaining bytes', async () => {
    const directory = await tempWorkspace()
    const content = `# notes\n\n${'x'.repeat(1200)}\n`
    await writeFile(join(directory, 'notes.md'), content, 'utf8')
    const server = await launch(directory, 'dsh_notes_read')
    try {
      const { bodies, meta } = await readAllPages(server, () => ({}), 400)
      expect(bodies.length).toBeGreaterThan(1)
      expect(bodies.join('')).toBe(content)
      expect(meta).toMatchObject({
        bytes: Buffer.byteLength(content, 'utf8'),
        hasMore: false,
        cap: 65_536,
        scope: 'session',
      })
      expect(typeof meta.updatedAt).toBe('string')
      expect(meta.returned).toBeLessThanOrEqual(400)
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('tells the reader when the offset is past the end of the notes', async () => {
    const directory = await tempWorkspace()
    await writeFile(join(directory, 'notes.md'), `## entry\n\n${'y'.repeat(200)}\n`, 'utf8')
    const server = await launch(directory, 'dsh_notes_read')
    try {
      const reply = await server.request('tools/call', {
        name: 'dsh_notes_read',
        arguments: { offset: 10_000 },
      })
      const text = reply.result?.content?.[0]?.text ?? ''
      expect(reply.result?.isError).toBeFalsy()
      expect(text).toContain('(the offset is past the end — start over at 0)')
      expect(readReply(text).meta.hasMore).toBe(false)
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('never splits a multi-byte character across notes pages', async () => {
    const directory = await tempWorkspace()
    // 800 CJK code points are 2400 bytes, so a 256-byte window pages many times.
    const content = `## 中文条目\n\n${'汉字'.repeat(400)}\n`
    await writeFile(join(directory, 'notes.md'), content, 'utf8')
    const server = await launch(directory, 'dsh_notes_read')
    try {
      const { bodies, meta } = await readAllPages(server, () => ({}), 256)
      expect(bodies.length).toBeGreaterThan(1)
      for (const body of bodies) expect(body).not.toContain('\uFFFD')
      expect(bodies.join('')).toBe(content)
      expect(meta.bytes).toBe(Buffer.byteLength(content, 'utf8'))
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('advertises tools.listChanged, notifies when a new turn changes shared-tools.json, and exits cleanly on EOF', async () => {
    const directory = await tempWorkspace()
    const server = await launch(directory, 'dsh_context_read')
    try {
      const init = await server.request('initialize', { protocolVersion: '2025-06-18' })
      expect((init.result as { capabilities?: { tools?: { listChanged?: boolean } } } | undefined)?.capabilities?.tools?.listChanged).toBe(true)

      const first = await server.request('tools/list')
      expect(first.result?.tools?.some(t => t.name === 'dsh_tool_team_task_list')).toBe(false)

      // Removing shared-tools.json at turn end must not emit a spurious notification.
      await rm(join(directory, 'shared-tools.json'), { force: true })
      await new Promise(resolve => setTimeout(resolve, 120))
      expect(server.notifications).toEqual([])

      // Publishing a new turn manifest with an added conditional tool notifies the client.
      const pending = server.nextNotification(3_000)
      await writeFile(join(directory, 'shared-tools.json'), JSON.stringify({
        sessionId: 'sess-test',
        turnId: 'turn-2',
        tools: [{
          name: 'dsh_tool_team_task_list',
          description: 'List shared tasks',
          inputSchema: { type: 'object', properties: {} },
          dshTool: 'team_task_list',
        }],
      }), 'utf8')
      const note = await pending
      expect(note).toEqual({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })

      const second = await server.request('tools/list')
      expect(second.result?.tools?.some(t => t.name === 'dsh_tool_team_task_list')).toBe(true)

      // The directory watcher must not hold the Node event loop open after stdin closes.
      expect(await server.closeInput()).toBe(0)
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('publishes server instructions, writes .mcp-ready.json on tools/list, and dispatches dt_, dm_, and legacy dsh_tool_ names', async () => {
    const directory = await tempWorkspace()
    await writeFile(join(directory, 'shared-tools.json'), JSON.stringify({
      sessionId: 'sess-test',
      turnId: 'turn-compact',
      tools: [
        { name: 'dt_present', description: 'Deliver files', inputSchema: { type: 'object', properties: {} }, dshTool: 'present' },
        { name: 'dm_paper_library__get_paper_page_image', description: 'Read page image', inputSchema: { type: 'object', properties: {} }, dshTool: 'mcp__paper_library__get_paper_page_image' },
        { name: 'dsh_tool_legacy_tool', description: 'Legacy shared tool', inputSchema: { type: 'object', properties: {} } },
      ],
    }), 'utf8')
    const server = await launch(directory, 'dsh_context_read')
    try {
      const init = await server.request('initialize', { protocolVersion: '2025-06-18' })
      const instructions = (init.result as { instructions?: string } | undefined)?.instructions ?? ''
      expect(instructions).toContain('dsh_session_query')
      expect(instructions).toContain('dt_<tool>')
      expect(instructions).toContain('dm_<server>__<tool>')

      const listed = await server.request('tools/list')
      const names = (listed.result?.tools ?? []).map(t => t.name)
      expect(names).toContain('dt_present')
      expect(names).toContain('dm_paper_library__get_paper_page_image')
      expect(names).toContain('dsh_tool_legacy_tool')

      const ready = JSON.parse(await readFile(join(directory, '.mcp-ready.json'), 'utf8')) as { sessionId: string; turnId: string; ts: number }
      expect(ready.sessionId).toBe('sess-test')
      expect(ready.turnId).toBe('turn-compact')
      expect(ready.ts).toBeGreaterThan(0)

      const dispatch = async (wireName: string, expectedBare: string) => {
        const requestsDir = join(directory, 'dsh-tool-requests')
        const pendingCall = server.request('tools/call', { name: wireName, arguments: { ok: true } })
        let reqFile: string | undefined
        await vi.waitFor(async () => {
          const files = await readdir(requestsDir).catch(() => [])
          reqFile = files.find(f => f.endsWith('.request.json'))
          expect(reqFile).toBeDefined()
        }, { timeout: 3_000 })
        const req = JSON.parse(await readFile(join(requestsDir, reqFile!), 'utf8')) as { id: string; tool: string }
        expect(req.tool).toBe(expectedBare)
        await rm(join(requestsDir, reqFile!), { force: true })
        await writeFile(join(requestsDir, `${req.id}.response.json`), JSON.stringify({ ok: true, text: `ran:${req.tool}` }), 'utf8')
        const reply = await pendingCall
        expect(reply.result?.isError).toBe(false)
        expect(reply.result?.content?.[0]?.text).toBe(`ran:${expectedBare}`)
      }

      await dispatch('dt_present', 'present')
      await dispatch('dm_paper_library__get_paper_page_image', 'mcp__paper_library__get_paper_page_image')
      await dispatch('dsh_tool_legacy_tool', 'legacy_tool')
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('uses manifest schema for dsh_session_query so disabled search hides action="search"', async () => {
    const directory = await tempWorkspace()
    await writeFile(join(directory, 'shared-tools.json'), JSON.stringify({
      sessionId: 'sess-test',
      turnId: 'turn-read-only',
      tools: [
        {
          name: 'dsh_session_query',
          description: 'Read a DSH session by exact id only.',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['read'] },
              sessionId: { type: 'string' },
            },
            required: ['action', 'sessionId'],
            additionalProperties: false,
          },
          dshTool: 'dsh_session_query',
        },
      ],
    }), 'utf8')
    const server = await launch(directory, 'dsh_session_query')
    try {
      const listed = await server.request('tools/list')
      const queryTool = (listed.result?.tools ?? []).find(tool => tool.name === 'dsh_session_query') as {
        description?: string
        inputSchema?: { properties?: Record<string, { enum?: unknown[] }>; required?: string[] }
      } | undefined
      expect(queryTool?.description).toBe('Read a DSH session by exact id only.')
      expect(queryTool?.inputSchema?.properties?.action?.enum).toEqual(['read'])
      expect(queryTool?.inputSchema?.properties?.query).toBeUndefined()
      expect(queryTool?.inputSchema?.required).toEqual(['action', 'sessionId'])
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('deferred-proxy keeps tools/list compact, searches with budget cap, and proxies calls with self-healing errors', async () => {
    const directory = await tempWorkspace()
    const bigSchema = {
      type: 'object',
      properties: Object.fromEntries(Array.from({ length: 30 }, (_, index) => [
        `param_${index}`,
        { type: 'string', description: `Detailed parameter description number ${index} `.repeat(4) },
      ])),
    }
    await writeFile(join(directory, 'shared-tools.json'), JSON.stringify({
      sessionId: 'sess-test',
      turnId: 'turn-proxy',
      tools: [
        { name: 'dt_present', title: '交付文件', description: 'Deliver files.', inputSchema: { type: 'object', properties: {} }, dshTool: 'present' },
        {
          name: 'dt_generate_image',
          title: '生成图片',
          description: 'Generate high-resolution images from a text prompt.',
          inputSchema: {
            type: 'object',
            properties: { prompt: { type: 'string' }, metadata: { type: 'object' } },
            required: ['prompt'],
          },
          dshTool: 'generate_image',
        },
        {
          name: 'dm_paper_library__search_papers',
          description: 'Search academic papers by keyword.',
          inputSchema: bigSchema,
          dshTool: 'mcp__paper_library__search_papers',
        },
        {
          name: 'dm_paper_library__get_paper',
          description: 'Fetch full paper metadata.',
          inputSchema: bigSchema,
          dshTool: 'mcp__paper_library__get_paper',
        },
      ],
    }), 'utf8')
    const server = await launch(
      directory,
      'dsh_context_read,dsh_notes_read,dsh_notes_write,dsh_notes_append,dsh_open_file,dsh_goal_update,dsh_skill_read,dsh_job_run,dsh_job_output,dsh_job_kill',
      {},
      ['--tool-exposure', 'deferred-proxy'],
    )
    try {
      const init = await server.request('initialize', { protocolVersion: '2025-06-18' })
      expect((init.result as { instructions?: string } | undefined)?.instructions).toContain('dsh_tool_search')
      expect((init.result as { instructions?: string } | undefined)?.instructions).toContain('dsh_tool_call')

      const listed = await server.request('tools/list')
      const names = (listed.result?.tools ?? []).map(t => t.name)
      expect(names).toContain('dsh_context_read')
      expect(names).toContain('dsh_notes_read')
      expect(names).toContain('dsh_skill_read')
      expect(names).toContain('dsh_open_file')
      expect(names).toContain('dt_present')
      expect(names).toContain('dsh_tool_search')
      expect(names).toContain('dsh_tool_call')
      // Non-core builtins and non-core shared tools stay hidden from tools/list.
      expect(names).not.toContain('dsh_job_run')
      expect(names).not.toContain('dsh_goal_update')
      expect(names).not.toContain('dt_generate_image')
      expect(names).not.toContain('dm_paper_library__search_papers')

      // Search finds hidden tools with schemas.
      const foundImage = await server.request('tools/call', {
        name: 'dsh_tool_search',
        arguments: { query: '生成图片' },
      })
      expect(foundImage.result?.isError).toBe(false)
      const imagePayload = JSON.parse(foundImage.result!.content![0]!.text) as {
        tools: { name: string; inputSchema?: { required?: string[] } }[]
      }
      expect(imagePayload.tools[0]?.name).toBe('dt_generate_image')
      expect(imagePayload.tools[0]?.inputSchema?.required).toEqual(['prompt'])

      // Budget cap keeps search response bounded even for huge schemas.
      const foundPapers = await server.request('tools/call', {
        name: 'dsh_tool_search',
        arguments: { query: 'paper', limit: 10 },
      })
      expect(foundPapers.result?.isError).toBe(false)
      const papersText = foundPapers.result!.content![0]!.text
      expect(Buffer.byteLength(papersText, 'utf8')).toBeLessThanOrEqual(8_500)
      const papersPayload = JSON.parse(papersText) as { tools: { name: string }[]; notice?: string }
      expect(papersPayload.tools.length).toBeGreaterThanOrEqual(1)
      expect(papersPayload.notice).toContain('inputSchema')

      // Proxy call dispatches cleanly, strips undeclared toolSummary, and unwraps quoted keys.
      const requestsDir = join(directory, 'dsh-tool-requests')
      const pendingOk = server.request('tools/call', {
        name: 'dsh_tool_call',
        arguments: {
          name: 'dt_generate_image',
          arguments: { prompt: 'mountain', metadata: { '"a@b"': 1 }, toolSummary: 'strip-me' },
          toolSummary: 'outer-summary',
        },
      })
      let reqFile: string | undefined
      await vi.waitFor(async () => {
        const files = await readdir(requestsDir).catch(() => [])
        reqFile = files.find(f => f.endsWith('.request.json'))
        expect(reqFile).toBeDefined()
      }, { timeout: 3_000 })
      const okReq = JSON.parse(await readFile(join(requestsDir, reqFile!), 'utf8')) as {
        id: string
        tool: string
        arguments: Record<string, unknown>
      }
      expect(okReq.tool).toBe('generate_image')
      expect(okReq.arguments).toEqual({ prompt: 'mountain', metadata: { 'a@b': 1 } })
      await rm(join(requestsDir, reqFile!), { force: true })
      await writeFile(join(requestsDir, `${okReq.id}.response.json`), JSON.stringify({ ok: true, text: 'ok [dsh-shared-result:11111111-1111-4111-8111-111111111111]' }), 'utf8')
      const okReply = await pendingOk
      expect(okReply.result?.isError).toBe(false)
      expect(okReply.result?.content?.[0]?.text).toContain('[dsh-shared-result:11111111-1111-4111-8111-111111111111]')

      // Self-healing error appends Expected inputSchema when target tool returns an error.
      const pendingErr = server.request('tools/call', {
        name: 'dsh_tool_call',
        arguments: { name: 'dt_generate_image', arguments: {} },
      })
      reqFile = undefined
      await vi.waitFor(async () => {
        const files = await readdir(requestsDir).catch(() => [])
        reqFile = files.find(f => f.endsWith('.request.json'))
        expect(reqFile).toBeDefined()
      }, { timeout: 3_000 })
      const errReq = JSON.parse(await readFile(join(requestsDir, reqFile!), 'utf8')) as { id: string }
      await rm(join(requestsDir, reqFile!), { force: true })
      await writeFile(join(requestsDir, `${errReq.id}.response.json`), JSON.stringify({ ok: false, error: 'prompt is required' }), 'utf8')
      const errReply = await pendingErr
      expect(errReply.result?.isError).toBe(true)
      expect(errReply.result?.content?.[0]?.text).toContain('prompt is required')
      expect(errReply.result?.content?.[0]?.text).toContain('Expected inputSchema for dt_generate_image')

      // Rejects unknown top-level keys and recursive proxy/search invocation.
      const badTop = await server.request('tools/call', {
        name: 'dsh_tool_call',
        arguments: { name: 'dt_generate_image', prompt: 'misplaced' },
      })
      expect(badTop.result?.isError).toBe(true)
      expect(badTop.result?.content?.[0]?.text).toContain('unexpected top-level key')

      const recursive = await server.request('tools/call', {
        name: 'dsh_tool_call',
        arguments: { name: 'dsh_tool_call', arguments: {} },
      })
      expect(recursive.result?.isError).toBe(true)
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('deferred mode unlocks matched tools via notifications/tools/list_changed without exposing dsh_tool_call', async () => {
    const directory = await tempWorkspace()
    await writeFile(join(directory, 'shared-tools.json'), JSON.stringify({
      sessionId: 'sess-test',
      turnId: 'turn-deferred',
      tools: [
        { name: 'dt_list_harness_models', description: 'List models.', inputSchema: { type: 'object', properties: {} }, dshTool: 'list_harness_models' },
        { name: 'dt_present', title: '交付文件', description: 'Deliver files.', inputSchema: { type: 'object', properties: {} }, dshTool: 'present' },
        { name: 'dt_latex_build', title: '编译 LaTeX', description: 'Compile LaTeX project to PDF.', inputSchema: { type: 'object', properties: {} }, dshTool: 'latex_build' },
      ],
    }), 'utf8')
    const server = await launch(
      directory,
      'dsh_context_read,dsh_notes_read,dsh_job_run',
      {},
      ['--tool-exposure', 'deferred'],
    )
    try {
      const firstList = await server.request('tools/list')
      const initialNames = (firstList.result?.tools ?? []).map(t => t.name)
      expect(initialNames).toContain('dsh_tool_search')
      expect(initialNames).toContain('dt_list_harness_models')
      expect(initialNames).not.toContain('dsh_tool_call')
      expect(initialNames).not.toContain('dt_latex_build')

      const search = await server.request('tools/call', {
        name: 'dsh_tool_search',
        arguments: { query: 'latex' },
      })
      expect(search.result?.isError).toBe(false)
      const notice = await server.nextNotification()
      expect(notice.method).toBe('notifications/tools/list_changed')

      const secondList = await server.request('tools/list')
      const unlockedNames = (secondList.result?.tools ?? []).map(t => t.name)
      expect(unlockedNames).toContain('dt_latex_build')
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('generates bounded dynamic category hints in dsh_tool_search and matches plugin keywords', async () => {
    const directory = await tempWorkspace()
    const manyCategories = Array.from({ length: 12 }, (_, index) => ({
      name: `dt_plugin_tool_${index}`,
      description: `Action ${index}.`,
      inputSchema: { type: 'object', properties: {} },
      dshTool: `plugin_tool_${index}`,
      group: `Plugin Category ${index + 1}`,
      plugin: `dsh-category-${index + 1}`,
      keywords: index === 0 ? ['desktop-automation', '桌面提醒', 'accessibility'] : [`kw_${index}`],
    }))
    await writeFile(join(directory, 'shared-tools.json'), JSON.stringify({
      sessionId: 'sess-test',
      turnId: 'turn-keywords',
      tools: manyCategories,
    }), 'utf8')
    const server = await launch(
      directory,
      'dsh_context_read,dsh_notes_read',
      {},
      ['--tool-exposure', 'deferred-proxy'],
    )
    try {
      const listed = await server.request('tools/list')
      const searchTool = (listed.result?.tools ?? []).find(tool => tool.name === 'dsh_tool_search')
      expect(searchTool?.description).toBeDefined()
      expect(searchTool!.description).toContain('Plugin Category 1')
      expect(searchTool!.description).toMatch(/\(\+\d+ more\)/u)
      expect(searchTool!.description).not.toContain('LaTeX')

      // Search by plugin English keyword that does not appear in tool name or description.
      const byEnKw = await server.request('tools/call', {
        name: 'dsh_tool_search',
        arguments: { query: 'accessibility' },
      })
      expect(byEnKw.result?.isError).toBe(false)
      const enPayload = JSON.parse(byEnKw.result!.content![0]!.text) as { tools: { name: string; group?: string }[] }
      expect(enPayload.tools[0]?.name).toBe('dt_plugin_tool_0')
      expect(enPayload.tools[0]?.group).toBe('Plugin Category 1')

      // Search by plugin Chinese keyword.
      const byZhKw = await server.request('tools/call', {
        name: 'dsh_tool_search',
        arguments: { query: '桌面提醒' },
      })
      const zhPayload = JSON.parse(byZhKw.result!.content![0]!.text) as { tools: { name: string }[] }
      expect(zhPayload.tools[0]?.name).toBe('dt_plugin_tool_0')

      // Search by plugin package name.
      const byPkg = await server.request('tools/call', {
        name: 'dsh_tool_search',
        arguments: { query: 'dsh-category-2' },
      })
      const pkgPayload = JSON.parse(byPkg.result!.content![0]!.text) as { tools: { name: string }[] }
      expect(pkgPayload.tools[0]?.name).toBe('dt_plugin_tool_1')
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('advertises resource and paging arguments on dsh_skill_read and forwards them to the host', async () => {
    const directory = await tempWorkspace()
    const requestsDir = join(directory, 'dsh-tool-requests')
    await mkdir(requestsDir, { recursive: true })
    await writeFile(join(directory, 'shared-tools.json'), JSON.stringify({
      sessionId: 'sess-test',
      turnId: 'turn-skill-page',
      tools: [],
    }), 'utf8')
    const server = await launch(directory, 'dsh_skill_read')
    try {
      const listed = await server.request('tools/list')
      const skillTool = (listed.result?.tools ?? []).find(tool => tool.name === 'dsh_skill_read') as
        | { inputSchema?: { properties?: Record<string, unknown>; required?: string[] } }
        | undefined
      expect(skillTool?.inputSchema?.required).toEqual(['name'])
      expect(Object.keys(skillTool?.inputSchema?.properties ?? {}).sort()).toEqual(['limit', 'name', 'offset', 'resource'])

      const args = { name: 'intelligent-ui', resource: 'references/compare.md', offset: 16384, limit: 8192 }
      const pending = server.request('tools/call', { name: 'dsh_skill_read', arguments: args })
      let requestFile = ''
      await vi.waitFor(async () => {
        const files = (await readdir(requestsDir)).filter(file => file.endsWith('.request.json'))
        expect(files).toHaveLength(1)
        requestFile = files[0]!
      }, { timeout: 3000 })
      const sent = JSON.parse(await readFile(join(requestsDir, requestFile), 'utf8')) as {
        id: string
        tool: string
        arguments: Record<string, unknown>
      }
      expect(sent.tool).toBe('dsh_skill_read')
      expect(sent.arguments).toEqual(args)
      await writeFile(
        join(requestsDir, `${sent.id}.response.json`),
        JSON.stringify({ ok: true, text: 'page two content' }),
        'utf8',
      )
      const reply = await pending
      expect(reply.result?.isError).toBe(false)
      expect(reply.result?.content?.[0]?.text).toBe('page two content')
    } finally {
      server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
