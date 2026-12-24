import { mkdir, mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { installLightweightSessionReferences, resolveSessionMentions } from '../src/session-mentions.ts'
import { querySessions, sessionQueryDefinition, type SessionQuerySource } from '../src/session-query-tool.ts'
import { isSessionSearchEnabled, readSessionSearchPreference, readSessionSearchStatus, setSessionSearchEnabled } from '../src/session-search-config.ts'
import {
  TogetherSessionSearchIndex,
  type LiveSessionLike,
  type SessionPersistenceLike,
  type SessionPersistenceSnapshotLike,
} from '../src/session-search-index.ts'

const signal = new AbortController().signal
const caller: SessionHeader = { id: SessionId('caller'), cwd: '/repo', version: 4, isSeeded: false, createdAt: 0 }
const target: SessionHeader = { ...caller, id: SessionId('target'), createdAt: 100 }
const other: SessionHeader = { ...target, id: SessionId('other'), cwd: '/elsewhere', createdAt: 200 }
const long = '你好🧪\n\u0001'.repeat(3000)
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const event = (seq: number, data: UserMessage): SessionEvent<'user/message'> => ({ type: 'user/message', seq: SessionSeq(seq), time: 0, data })
const assistantEvent = (seq: number, text: string): SessionEvent<'assistant/message'> => ({
  type: 'assistant/message',
  seq: SessionSeq(seq),
  time: 0,
  data: {
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  },
} as unknown as SessionEvent<'assistant/message'>)
const titleEvent = (seq: number, title: string): SessionEvent => ({
  type: 'session/title',
  seq: SessionSeq(seq),
  time: 0,
  data: { title, messageSeqs: [], source: { kind: 'fallback' } },
} as unknown as SessionEvent)
const injected: UserMessage = { ...user('keyword: internal prompt'), source: { kind: 'federated-harness', form: 'notice', summary: 'internal' } }

function fixture(events: readonly SessionEvent[] = []) {
  return {
    readSession: vi.fn(async () => ({ session: target, events })),
    readTitleSnapshot: vi.fn(async () => ({ session: target, title: { title: 'Target title' } })),
    searchSessions: vi.fn<NonNullable<SessionQuerySource['searchSessions']>>(async () => {
      throw new Error('official searchSessions must not be called')
    }),
    filterSessions: vi.fn<NonNullable<SessionQuerySource['filterSessions']>>(async () => [
      { header: target },
      { header: other },
    ]),
  } satisfies SessionQuerySource
}

interface StoredMockSession {
  header: SessionHeader
  revision: string
  events: SessionEvent[]
  corrupt?: boolean
}

function mockPersistence(initial: readonly StoredMockSession[]) {
  const map = new Map<string, StoredMockSession>()
  for (const entry of initial) map.set(String(entry.header.id), entry)
  const openSpy = vi.fn(async (id: SessionId) => {
    const entry = map.get(String(id))
    if (entry === undefined) throw new Error(`missing session ${String(id)}`)
    if (entry.corrupt) throw new Error('corrupt session log: /private/path/session.v3.jsonl.zstd')
    return {
      id: entry.header.id,
      header: entry.header,
      async read(offset = 0) {
        return { events: entry.events.filter(ev => Number(ev.seq) >= offset) }
      },
      async close() {},
    }
  })
  const listSpy = vi.fn(async (): Promise<readonly SessionPersistenceSnapshotLike[]> =>
    [...map.values()].map(entry => ({
      header: entry.header,
      revision: entry.revision,
      eventCount: entry.events.length,
    })),
  )
  const persistence: SessionPersistenceLike = {
    list: listSpy,
    open: openSpy,
  }
  return { persistence, map, openSpy, listSpy }
}

describe('session query', () => {
  const indexes: TogetherSessionSearchIndex[] = []
  afterEach(() => {
    for (const idx of indexes.splice(0)) idx.close()
  })

  it('continues long UTF-8 messages without revealing injected text or losing older rows', async () => {
    const source = fixture([event(0, user('earlier')), event(1, injected), event(2, user(long))])
    let cursor: string | undefined
    const chunks: string[] = []
    for (let index = 0; index < 12; index++) {
      const result = await querySessions(source, caller, { action: 'read', sessionId: 'target', role: 'user', limit: 1, cursor }, signal)
      expect(Buffer.byteLength(result)).toBeLessThanOrEqual(12 * 1024)
      const page = JSON.parse(result)
      expect(page.items).toHaveLength(1)
      chunks.push(page.items[0].text)
      cursor = page.nextCursor
      if (!cursor) break
    }
    expect(cursor).toBeUndefined()
    expect(chunks.at(-1)).toBe('earlier')
    expect(chunks.slice(0, -1).join('')).toBe(long)
  })

  it('bypasses official searchSessions and searches workspace, explicit cwd, and all workspaces via TogetherSessionSearchIndex', async () => {
    const sRepoNew: SessionHeader = { ...caller, id: SessionId('repo-new'), createdAt: 300 }
    const sRepoOld: SessionHeader = { ...caller, id: SessionId('repo-old'), createdAt: 100 }
    const sOtherWs: SessionHeader = { ...caller, id: SessionId('other-ws'), cwd: '/other-project', createdAt: 250 }
    const { persistence, openSpy } = mockPersistence([
      {
        header: sRepoNew,
        revision: 'r1',
        events: [
          titleEvent(0, 'Repo New Title'),
          event(1, user('Testing EWA algorithm and 超声主动视觉 pipeline')),
          event(2, injected),
        ],
      },
      {
        header: sRepoOld,
        revision: 'r1',
        events: [
          titleEvent(0, 'Repo Old Title'),
          assistantEvent(1, 'Assistant mentioned EWA tuning earlier'),
        ],
      },
      {
        header: sOtherWs,
        revision: 'r1',
        events: [
          titleEvent(0, 'Other Workspace Title'),
          event(1, user('Cross-workspace EWA benchmark notes')),
        ],
      },
    ])
    const index = new TogetherSessionSearchIndex(undefined, {
      dbPath: ':memory:',
      getPersistence: () => persistence,
    })
    indexes.push(index)
    const source = fixture()

    // 1. Default scope ("workspace") searches only caller.cwd and never calls official searchSessions.
    const wsPage1 = JSON.parse(await querySessions(source, caller, {
      action: 'search', query: 'ewa', limit: 1,
    }, signal, { searchIndex: index }))
    expect(source.searchSessions).not.toHaveBeenCalled()
    expect(wsPage1.items).toEqual([{
      sessionId: sRepoNew.id, title: 'Repo New Title', seq: 1, role: 'user',
      excerpt: 'Testing EWA algorithm and 超声主动视觉 pipeline',
    }])
    expect(typeof wsPage1.nextCursor).toBe('string')

    // Page 2 continues cleanly and skips already-indexed sessions (0 extra opens).
    const opensAfterFirst = openSpy.mock.calls.length
    const wsPage2 = JSON.parse(await querySessions(source, caller, {
      action: 'search', query: 'ewa', limit: 2, cursor: wsPage1.nextCursor,
    }, signal, { searchIndex: index }))
    expect(openSpy.mock.calls.length).toBe(opensAfterFirst)
    expect(wsPage2.items).toEqual([{
      sessionId: sRepoOld.id, title: 'Repo Old Title', seq: 1, role: 'assistant',
      excerpt: 'Assistant mentioned EWA tuning earlier',
    }])
    expect(wsPage2.nextCursor).toBeUndefined()

    // Cursor mismatch across role or scope rejects cleanly.
    await expect(querySessions(source, caller, {
      action: 'search', query: 'ewa', role: 'user', cursor: wsPage1.nextCursor,
    }, signal, { searchIndex: index })).rejects.toThrow('Cursor does not match')
    await expect(querySessions(source, caller, {
      action: 'search', query: 'ewa', scope: 'all', cursor: wsPage1.nextCursor,
    }, signal, { searchIndex: index })).rejects.toThrow('Cursor does not match')

    // 2. Cross-workspace search (`scope: 'all'`) returns hits across all workspaces with `cwd`.
    const allPage = JSON.parse(await querySessions(source, caller, {
      action: 'search', query: 'ewa', scope: 'all', limit: 8,
    }, signal, { searchIndex: index }))
    expect(allPage.items.map((item: { sessionId: string; cwd?: string }) => [item.sessionId, item.cwd])).toEqual([
      [sRepoNew.id, '/repo'],
      [sOtherWs.id, '/other-project'],
      [sRepoOld.id, '/repo'],
    ])

    // 3. Explicit `cwd` targets a specific workspace, and combining `scope: 'all'` with `cwd` is rejected.
    const explicitCwd = JSON.parse(await querySessions(source, caller, {
      action: 'search', query: 'ewa', cwd: '/other-project',
    }, signal, { searchIndex: index }))
    expect(explicitCwd.items).toEqual([{
      sessionId: sOtherWs.id, cwd: '/other-project', title: 'Other Workspace Title', seq: 1, role: 'user',
      excerpt: 'Cross-workspace EWA benchmark notes',
    }])
    await expect(querySessions(source, caller, {
      action: 'search', query: 'ewa', scope: 'all', cwd: '/other-project',
    }, signal, { searchIndex: index })).rejects.toThrow('Cannot specify cwd')

    // 4. Chinese trigram (>=3 chars) and short (<3 chars) queries both work, and injected notices are excluded.
    const zhLong = JSON.parse(await querySessions(source, caller, {
      action: 'search', query: '超声主动',
    }, signal, { searchIndex: index }))
    expect(zhLong.items.map((i: { sessionId: string }) => i.sessionId)).toEqual([sRepoNew.id])

    const zhShort = JSON.parse(await querySessions(source, caller, {
      action: 'search', query: '超声',
    }, signal, { searchIndex: index }))
    expect(zhShort.items.map((i: { sessionId: string }) => i.sessionId)).toEqual([sRepoNew.id])

    const noInjected = JSON.parse(await querySessions(source, caller, {
      action: 'search', query: 'internal prompt',
    }, signal, { searchIndex: index }))
    expect(noInjected.items).toEqual([])
  })

  it('handles incremental delta updates, corrupt session caching, live sessions, and sync time budgets', async () => {
    const sLive: SessionHeader = { ...caller, id: SessionId('live-1'), createdAt: 400 }
    const sGrowing: SessionHeader = { ...caller, id: SessionId('growing-1'), createdAt: 300 }
    const sCorrupt: SessionHeader = { ...caller, id: SessionId('corrupt-1'), createdAt: 200 }
    const { persistence, map, openSpy } = mockPersistence([
      { header: sGrowing, revision: 'rev-1', events: [event(0, user('initial message alpha'))] },
      { header: sCorrupt, revision: 'rev-bad', events: [], corrupt: true },
    ])
    const liveEvents: SessionEvent[] = [event(0, user('unsaved live turn zebra'))]
    const liveSession: LiveSessionLike = {
      header: sLive,
      get seq() { return liveEvents.length },
      snapshotEvents: () => liveEvents,
    }
    const index = new TogetherSessionSearchIndex(undefined, {
      dbPath: ':memory:',
      getPersistence: () => persistence,
      getLiveSessions: () => ({ list: () => [liveSession] }),
    })
    indexes.push(index)

    // Live session is immediately searchable; corrupt session is cached and reported as skipped.
    const r1 = JSON.parse(await querySessions(undefined, caller, { action: 'search', query: 'zebra' }, signal, { searchIndex: index }))
    expect(r1.items.map((i: { sessionId: string }) => i.sessionId)).toEqual([sLive.id])
    expect(r1.skipped).toBe(1)
    expect(openSpy).toHaveBeenCalledTimes(2) // growing-1 + corrupt-1

    // Second search with unchanged revisions opens 0 persisted sessions (corrupt-1 stays cached!).
    const r2 = JSON.parse(await querySessions(undefined, caller, { action: 'search', query: 'alpha' }, signal, { searchIndex: index }))
    expect(r2.items.map((i: { sessionId: string }) => i.sessionId)).toEqual([sGrowing.id])
    expect(openSpy).toHaveBeenCalledTimes(2)

    // Appending a new event + bumping revision indexes only the delta.
    const growing = map.get(String(sGrowing.id))!
    growing.events.push(event(1, user('delta appended omega')))
    growing.revision = 'rev-2'
    const r3 = JSON.parse(await querySessions(undefined, caller, { action: 'search', query: 'omega' }, signal, { searchIndex: index }))
    expect(r3.items.map((i: { sessionId: string }) => i.sessionId)).toEqual([sGrowing.id])
    expect(r3.items[0].seq).toBe(1)
    expect(openSpy).toHaveBeenCalledTimes(3)

    // Deleting a persisted session removes it from the index.
    map.delete(String(sGrowing.id))
    const r4 = JSON.parse(await querySessions(undefined, caller, { action: 'search', query: 'omega' }, signal, { searchIndex: index }))
    expect(r4.items).toEqual([])
  })

  it('respects per-call syncBudgetMs and resumes cold indexing across calls without losing progress', async () => {
    const s1: SessionHeader = { ...caller, id: SessionId('budget-1'), createdAt: 300 }
    const s2: SessionHeader = { ...caller, id: SessionId('budget-2'), createdAt: 200 }
    const s3: SessionHeader = { ...caller, id: SessionId('budget-3'), createdAt: 100 }
    const { persistence, openSpy } = mockPersistence([
      { header: s1, revision: 'r1', events: [event(0, user('budget needle one'))] },
      { header: s2, revision: 'r1', events: [event(0, user('budget needle two'))] },
      { header: s3, revision: 'r1', events: [event(0, user('budget needle three'))] },
    ])
    const slowPersistence: SessionPersistenceLike = {
      list: persistence.list,
      async open(id, access, opts) {
        await new Promise(resolve => setTimeout(resolve, 15))
        return persistence.open(id, access, opts)
      },
    }
    const index = new TogetherSessionSearchIndex(undefined, {
      dbPath: ':memory:',
      syncBudgetMs: 10,
      getPersistence: () => slowPersistence,
    })
    indexes.push(index)

    // First call indexes at least 1 newest session, hits budget, and returns partial progress.
    const first = JSON.parse(await querySessions(undefined, caller, { action: 'search', query: 'budget needle' }, signal, { searchIndex: index }))
    expect(first.items.map((i: { sessionId: string }) => i.sessionId)).toEqual([s1.id])
    expect(first.indexing).toEqual({ indexed: 1, total: 3, complete: false })
    expect(openSpy).toHaveBeenCalledTimes(1)

    // Subsequent calls resume from where the first stopped without re-opening already-indexed sessions.
    const second = JSON.parse(await querySessions(undefined, caller, { action: 'search', query: 'budget needle' }, signal, { searchIndex: index }))
    expect(second.items.map((i: { sessionId: string }) => i.sessionId)).toEqual([s1.id, s2.id])
    expect(second.indexing).toEqual({ indexed: 2, total: 3, complete: false })
    expect(openSpy).toHaveBeenCalledTimes(2)

    const third = JSON.parse(await querySessions(undefined, caller, { action: 'search', query: 'budget needle' }, signal, { searchIndex: index }))
    expect(third.items.map((i: { sessionId: string }) => i.sessionId)).toEqual([s1.id, s2.id, s3.id])
    expect(third.indexing).toBeUndefined()
    expect(openSpy).toHaveBeenCalledTimes(3)
  })

  it('streams multi-frame .jsonl.zstd files on disk with incremental byte-offset appends and workspace filtering', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-together-disk-search-'))
    try {
      const s1Dir = join(dir, 'ws-a', 'disk-1')
      const s2Dir = join(dir, 'ws-b', 'disk-2')
      await mkdir(s1Dir, { recursive: true })
      await mkdir(s2Dir, { recursive: true })

      const s1File = join(s1Dir, 'session.v4.jsonl.zstd')
      const s2File = join(s2Dir, 'session.v4.jsonl')

      const frame = (obj: unknown) => zstdCompressSync(Buffer.from(`${JSON.stringify(obj)}\n`, 'utf8'))
      const s1Header = { type: 'session', id: 'disk-1', cwd: '/repo', version: 4, isSeeded: false, createdAt: 500 }
      const s1Frames = Buffer.concat([
        frame(s1Header),
        frame(titleEvent(0, 'Disk Zstd Session')),
        frame(event(1, user('First zstd frame needle 激光雷达'))),
        frame(event(2, injected)),
      ])
      await writeFile(s1File, s1Frames)

      const s2Header = { type: 'session', id: 'disk-2', cwd: '/other', version: 4, isSeeded: false, createdAt: 400 }
      await writeFile(s2File, [
        JSON.stringify(s2Header),
        JSON.stringify(event(0, user('Plain jsonl cross-workspace needle 激光雷达'))),
      ].join('\n') + '\n', 'utf8')

      const index = new TogetherSessionSearchIndex(undefined, {
        dbPath: join(dir, 'index.sqlite'),
        sessionsDir: dir,
      })
      indexes.push(index)

      // Single-workspace search sees only disk-1 (skipping disk-2 body with header-only cache).
      const ws = JSON.parse(await querySessions(undefined, caller, {
        action: 'search', query: '激光雷达',
      }, signal, { searchIndex: index }))
      expect(ws.items).toEqual([{
        sessionId: 'disk-1', title: 'Disk Zstd Session', seq: 1, role: 'user',
        excerpt: 'First zstd frame needle 激光雷达',
      }])

      // Appending a new Zstd frame is picked up incrementally by byte_offset resume!
      await appendFile(s1File, frame(event(3, user('Appended frame token 超声波束'))))
      const appended = JSON.parse(await querySessions(undefined, caller, {
        action: 'search', query: '超声波束',
      }, signal, { searchIndex: index }))
      expect(appended.items).toEqual([{
        sessionId: 'disk-1', title: 'Disk Zstd Session', seq: 3, role: 'user',
        excerpt: 'Appended frame token 超声波束',
      }])

      // All-workspace search promotes disk-2 from header-only and returns both workspaces with cwd.
      const all = JSON.parse(await querySessions(undefined, caller, {
        action: 'search', query: '激光雷达', scope: 'all',
      }, signal, { searchIndex: index }))
      expect(all.items.map((item: { sessionId: string; cwd?: string }) => [item.sessionId, item.cwd])).toEqual([
        ['disk-1', '/repo'],
        ['disk-2', '/other'],
      ])
    } finally {
      for (const idx of indexes.splice(0)) idx.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reads and paginates across working directories without returning storage information', async () => {
    const source = fixture()
    const history = [event(0, user('older')), event(1, user('newer')), event(2, user('after anchor'))]
    source.readSession.mockResolvedValue({ session: other, events: history })
    const args = { action: 'read', sessionId: other.id, limit: 1 }
    const page = JSON.parse(await querySessions(source, { id: caller.id, version: caller.version, isSeeded: false, createdAt: 0 }, { ...args, throughSeq: 1 }, signal))
    expect(page).toEqual({ sessionId: other.id, items: [{ seq: 1, role: 'user', offset: 0, text: 'newer' }], nextCursor: expect.any(String) })
    expect(JSON.parse(await querySessions(source, caller, { ...args, cursor: page.nextCursor }, signal))).toEqual({
      sessionId: other.id, items: [{ seq: 0, role: 'user', offset: 0, text: 'older' }],
    })
  })

  it('does not return content for a mismatched or missing session ID', async () => {
    const source = fixture([event(0, user('private content'))])
    const unavailable = /^Session unavailable on this DSH instance\.$/
    await expect(querySessions(source, caller, { action: 'read', sessionId: other.id }, signal)).rejects.toThrow(unavailable)
    source.readSession.mockRejectedValueOnce(new Error('/private/unavailable/log'))
    await expect(querySessions(source, caller, { action: 'read', sessionId: 'missing' }, signal)).rejects.toThrow(unavailable)
  })

  it('enumerates the session query schema alongside other registered tools', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    ctx.tools.register(sessionQueryDefinition(ctx))
    ctx.tools.register(defineContentToolFixture({ name: 'other_tool', description: 'Another registered tool', parameters: {}, async execute() { return [] } }))
    expect(ctx.tools.schemas()).toEqual([
      expect.objectContaining({ name: 'dsh_session_query', parameters: expect.objectContaining({ type: 'object', required: ['action'] }) }),
      expect.objectContaining({ name: 'other_tool' }),
    ])
  })

  it('prunes action="search" and query from schema and rejects search calls when searchEnabled is false', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    ctx.tools.register(sessionQueryDefinition(ctx, { searchEnabled: false }))
    const schema = ctx.tools.schemas()[0]!
    expect(schema.name).toBe('dsh_session_query')
    const props = (schema.parameters as { properties?: Record<string, { enum?: unknown[] }> }).properties ?? {}
    expect(props.action?.enum).toEqual(['read'])
    expect(props.query).toBeUndefined()
    expect((schema.parameters as { required?: string[] }).required).toEqual(expect.arrayContaining(['action', 'sessionId']))

    const source = fixture([event(0, user('hello'))])
    await expect(querySessions(source, caller, { action: 'search', query: 'hello' }, signal, { searchEnabled: false })).rejects.toThrow()
    const page = JSON.parse(await querySessions(source, caller, { action: 'read', sessionId: target.id }, signal, { searchEnabled: false }))
    expect(page.items).toHaveLength(1)
  })

  it('falls back to bounded filterSessions scan without calling official searchSessions when persistence index is absent', async () => {
    const s1: SessionHeader = { ...caller, id: SessionId('s-newest'), createdAt: 300 }
    const sBroken: SessionHeader = { ...caller, id: SessionId('s-broken'), createdAt: 200 }
    const s2: SessionHeader = { ...caller, id: SessionId('s-older'), createdAt: 100 }
    const eventsById = new Map<string, readonly SessionEvent[]>([
      [s1.id, [event(0, user('First keyword match')), event(1, injected)]],
      [s2.id, [event(0, user('Second keyword match'))]],
    ])
    const searchSessions = vi.fn<NonNullable<SessionQuerySource['searchSessions']>>(async () => {
      throw new Error('must never call official searchSessions')
    })
    const filterSessions = vi.fn<NonNullable<SessionQuerySource['filterSessions']>>(async () => [
      { header: s1 },
      { header: other },
      { header: sBroken },
      { header: s2 },
    ])
    const readSession = vi.fn<SessionQuerySource['readSession']>(async id => {
      if (id === sBroken.id) throw new Error('v3->v4 migration refused: /private/path')
      const header = id === s1.id ? s1 : s2
      return { session: header, events: eventsById.get(id) ?? [] }
    })
    const readTitleSnapshot = vi.fn<SessionQuerySource['readTitleSnapshot']>(async id => {
      if (id === s2.id) throw new Error('title unreadable')
      return { session: s1, title: { title: 'Newest title' } }
    })
    const source: SessionQuerySource = { searchSessions, filterSessions, readSession, readTitleSnapshot }

    const first = JSON.parse(await querySessions(source, caller, { action: 'search', query: 'keyword', limit: 1 }, signal))
    expect(searchSessions).not.toHaveBeenCalled()
    expect(filterSessions).toHaveBeenCalledWith([{ kind: 'cwd', values: ['/repo'] }], signal)
    expect(first.items).toEqual([{ sessionId: s1.id, title: 'Newest title', seq: 0, role: 'user', excerpt: 'First keyword match' }])
    expect(first.skipped).toBe(0)
    expect(typeof first.nextCursor).toBe('string')

    const second = JSON.parse(await querySessions(source, caller, { action: 'search', query: 'keyword', limit: 2, cursor: first.nextCursor }, signal))
    expect(searchSessions).not.toHaveBeenCalled()
    expect(second.items).toEqual([{ sessionId: s2.id, seq: 0, role: 'user', excerpt: 'Second keyword match' }])
    expect(second.skipped).toBe(2)
    expect(second.nextCursor).toBeUndefined()
  })
})

describe('session search config and immediate live toggle', () => {
  let home: string | undefined

  afterEach(async () => {
    vi.unstubAllEnvs()
    if (home !== undefined) await rm(home, { recursive: true, force: true })
    home = undefined
  })

  it('toggles Together built-in search immediately without restartRequired or touching configEditor', async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh-together-session-search-'))
    vi.stubEnv('DSH_HOME', home)
    const edit = vi.fn(async () => { throw new Error('must not hot-reload session-query-sqlite') })
    const fakeCtx = {
      get: (key: string) => key === 'sessionPersistence' ? {} : key === 'configEditor' ? { edit } : undefined,
    } as unknown as Context

    const expectedPath = join(home, 'federated-harness', 'together-session-search.sqlite')
    expect(isSessionSearchEnabled(fakeCtx)).toBe(true)
    expect(readSessionSearchStatus(fakeCtx)).toEqual({
      available: true, enabled: true, activeEnabled: true, restartRequired: false, configurable: true, openAt: 'first-search', path: expectedPath,
    })

    const disabled = await setSessionSearchEnabled(fakeCtx, false)
    expect(edit).not.toHaveBeenCalled()
    expect(readSessionSearchPreference()).toBe(false)
    expect(disabled).toEqual({
      available: true, enabled: false, activeEnabled: false, restartRequired: false, configurable: true, openAt: 'never', path: expectedPath,
    })
    expect(isSessionSearchEnabled(fakeCtx)).toBe(false)

    const reenabled = await setSessionSearchEnabled(fakeCtx, true)
    expect(edit).not.toHaveBeenCalled()
    expect(readSessionSearchPreference()).toBe(true)
    expect(reenabled).toEqual({
      available: true, enabled: true, activeEnabled: true, restartRequired: false, configurable: true, openAt: 'first-search', path: expectedPath,
    })
    expect(isSessionSearchEnabled(fakeCtx)).toBe(true)
  })

  it('degrades gracefully on profiles without sessionPersistence or sessionQuery', async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh-together-session-search-'))
    vi.stubEnv('DSH_HOME', home)
    const noQuery = { get: () => undefined } as unknown as Context
    expect(isSessionSearchEnabled(noQuery)).toBe(false)
    expect(readSessionSearchStatus(noQuery)).toEqual({
      available: false, enabled: false, activeEnabled: false, restartRequired: false, configurable: false, reason: 'no-session-query',
    })
  })
})

const uri = `dsh-session:${Buffer.from(JSON.stringify('target')).toString('base64url')}`
const cited = user(`请继续 @[title](${uri}) 并参考 ${uri}`)
const text = (message: UserMessage) => message.content.map(block => block.type === 'text' ? block.text : '').join('\n')

describe('lightweight session mentions', () => {
  it('replaces direct mentions, deduplicates the retrieval hint and leaves injected messages untouched', () => {
    const resolved = resolveSessionMentions(cited)
    expect(resolved.id).toBe(cited.id)
    expect(text(resolved)).toContain('请继续 @target 并参考 @target')
    expect(text(resolved)).toContain('ids: ["target"]')
    expect(text(resolved)).toContain('dsh_session_query')
    expect(text(resolved)).not.toContain('dsh-session:')
    expect(resolveSessionMentions({ ...cited, source: injected.source }).content).toBe(cited.content)
    expect(text(resolveSessionMentions(user('@[bad](dsh-session:a)')))).not.toContain('dsh-session:')
  })

  it.each([false, true])('runs inside both prepend consumers (reverse registration: %s)', async reverse => {
    const ctx = new Context()
    const consumed: string[] = []
    const consume = (name: string) => ctx.on('agent/pre-step', async (_payload, next) => {
      const decision = await next()
      if (decision.kind === 'enter') consumed.push(`${name}: ${text(decision.messages[0]!)}`)
      return name === 'route' ? { kind: 'reject' } : decision
    }, { prepend: true })
    consume(reverse ? 'route' : 'snapshot')
    const dispose = installLightweightSessionReferences(ctx)
    consume(reverse ? 'snapshot' : 'route')
    const run = () => ctx.waterfall(ctx, 'agent/pre-step', { messages: [cited], turn: 1, step: 1, signal } as never,
      async () => ({ kind: 'enter', messages: [cited] }))
    expect((await run()).kind).toBe('reject')
    expect(consumed.some(value => value.startsWith('route:'))).toBe(true)
    expect(consumed.every(value => value.includes('dsh_session_query') && !value.includes(uri))).toBe(true)
    consumed.length = 0
    dispose()
    await run()
    expect(consumed.every(value => value.includes(uri))).toBe(true)
  })
})
