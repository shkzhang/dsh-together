import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { installLightweightSessionReferences, resolveSessionMentions } from '../src/session-mentions.ts'
import { querySessions, sessionQueryDefinition, type SessionQuerySource } from '../src/session-query-tool.ts'
import { isSessionSearchEnabled, readSessionSearchPreference, readSessionSearchStatus, setSessionSearchEnabled } from '../src/session-search-config.ts'

const signal = new AbortController().signal
const caller: SessionHeader = { id: SessionId('caller'), cwd: '/repo', version: 4, isSeeded: false, createdAt: 0 }
const target: SessionHeader = { ...caller, id: SessionId('target') }
const other = { ...target, id: SessionId('other'), cwd: '/elsewhere' }
const long = '你好🧪\n\u0001'.repeat(3000)
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const event = (seq: number, data: UserMessage): SessionEvent<'user/message'> => ({ type: 'user/message', seq: SessionSeq(seq), time: 0, data })
const injected: UserMessage = { ...user('keyword: internal prompt'), source: { kind: 'federated-harness', form: 'notice', summary: 'internal' } }
function fixture(events: readonly SessionEvent[] = []) {
  return {
    readSession: vi.fn(async () => ({ session: target, events })),
    readTitleSnapshot: vi.fn(async () => ({ session: target, title: { title: 'Target title' } })),
    searchSessions: vi.fn<SessionQuerySource['searchSessions']>(async () => ({ items: [{ header: target }, { header: other }], nextCursor: 'provider-cursor' })),
  } satisfies SessionQuerySource
}

describe('session query', () => {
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

  it('binds the workspace filter and returns a verified human match and provider continuation', async () => {
    const source = fixture([event(0, user('Keyword: real message')), event(1, injected)])
    const args = { action: 'search', query: 'keyword', role: 'user' }
    const page = JSON.parse(await querySessions(source, caller, args, signal))
    expect(source.searchSessions).toHaveBeenCalledWith(expect.objectContaining({
      sessionFilters: [{ kind: 'cwd', values: ['/repo'] }], eventFilters: [{ kind: 'type', values: ['user/message'] }],
    }), { signal })
    expect(source.readSession).toHaveBeenCalledExactlyOnceWith(target.id)
    expect(page.items).toEqual([{ sessionId: 'target', title: 'Target title', seq: 0, role: 'user', excerpt: 'Keyword: real message' }])
    await querySessions(source, caller, { ...args, cursor: page.nextCursor }, signal)
    expect(source.searchSessions).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'provider-cursor' }), { signal })
    await expect(querySessions(source, caller, { ...args, role: 'all', cursor: page.nextCursor }, signal)).rejects.toThrow('Cursor does not match')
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

  it('falls back to workspace-scoped filterSessions when the SQLite index fails on an unreadable persisted session', async () => {
    const s1: SessionHeader = { ...caller, id: SessionId('s-newest'), createdAt: 300 }
    const sBroken: SessionHeader = { ...caller, id: SessionId('s-broken'), createdAt: 200 }
    const s2: SessionHeader = { ...caller, id: SessionId('s-older'), createdAt: 100 }
    const eventsById = new Map<string, readonly SessionEvent[]>([
      [s1.id, [event(0, user('First keyword match')), event(1, injected)]],
      [s2.id, [event(0, user('Second keyword match'))]],
    ])
    const persistenceError = Object.assign(
      new Error('session-search persistence observation failed: /private/path/session.v3.jsonl.zstd'),
      { code: 'SESSION_QUERY_PERSISTENCE_FAILED' },
    )
    const searchSessions = vi.fn<SessionQuerySource['searchSessions']>(async () => { throw persistenceError })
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

    const first = JSON.parse(await querySessions(source, caller, { action: 'search', query: 'keyword', limit: 1 }, signal, { indexRetryCooldownMs: 60_000 }))
    expect(searchSessions).toHaveBeenCalledTimes(1)
    expect(filterSessions).toHaveBeenCalledWith([{ kind: 'cwd', values: ['/repo'] }], signal)
    expect(first.items).toEqual([{ sessionId: s1.id, title: 'Newest title', seq: 0, role: 'user', excerpt: 'First keyword match' }])
    expect(first.skipped).toBe(0)
    expect(typeof first.nextCursor).toBe('string')

    // Page 2 uses the fallback cursor directly without retrying the failing SQLite index.
    const second = JSON.parse(await querySessions(source, caller, { action: 'search', query: 'keyword', limit: 2, cursor: first.nextCursor }, signal, { indexRetryCooldownMs: 60_000 }))
    expect(searchSessions).toHaveBeenCalledTimes(1)
    expect(second.items).toEqual([{ sessionId: s2.id, seq: 0, role: 'user', excerpt: 'Second keyword match' }])
    // `other` (wrong cwd) + `sBroken` (readSession threw) are skipped without aborting search.
    expect(second.skipped).toBe(2)
    expect(second.nextCursor).toBeUndefined()

    // A fresh search during the cooldown skips the broken index and hits fallback directly.
    const third = JSON.parse(await querySessions(source, caller, { action: 'search', query: 'keyword', limit: 2 }, signal, { indexRetryCooldownMs: 60_000 }))
    expect(searchSessions).toHaveBeenCalledTimes(1)
    expect(third.items).toHaveLength(2)
  })

  it('does not fall back when full-text search is explicitly disabled (SESSION_QUERY_SEARCH_DISABLED)', async () => {
    const disabledError = Object.assign(
      new Error('session search is disabled: openAt "never"'),
      { code: 'SESSION_QUERY_SEARCH_DISABLED' },
    )
    const filterSessions = vi.fn<NonNullable<SessionQuerySource['filterSessions']>>(async () => [{ header: target }])
    const source: SessionQuerySource = {
      ...fixture([event(0, user('hello'))]),
      searchSessions: vi.fn(async () => { throw disabledError }),
      filterSessions,
    }
    await expect(querySessions(source, caller, { action: 'search', query: 'hello' }, signal)).rejects.toThrow(/openAt: never/)
    expect(filterSessions).not.toHaveBeenCalled()
  })

  it('skips individual unreadable hits returned by the primary index instead of failing the page', async () => {
    const broken: SessionHeader = { ...caller, id: SessionId('broken-hit') }
    const source: SessionQuerySource = {
      searchSessions: vi.fn(async () => ({ items: [{ header: broken }, { header: target }] })),
      readSession: vi.fn(async id => {
        if (id === broken.id) throw new Error('corrupt session log')
        return { session: target, events: [event(0, user('Recovered match'))] }
      }),
      readTitleSnapshot: vi.fn(async () => ({ session: target, title: { title: 'Recovered' } })),
    }
    const page = JSON.parse(await querySessions(source, caller, { action: 'search', query: 'recovered' }, signal))
    expect(page.items).toEqual([{ sessionId: target.id, title: 'Recovered', seq: 0, role: 'user', excerpt: 'Recovered match' }])
    expect(page.skipped).toBe(1)
  })
})

describe('session search config and version compatibility', () => {
  let home: string | undefined

  afterEach(async () => {
    vi.unstubAllEnvs()
    if (home !== undefined) await rm(home, { recursive: true, force: true })
    home = undefined
  })

  it('persists preference without calling configEditor and tracks restartRequired across live states', async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh-together-session-search-'))
    vi.stubEnv('DSH_HOME', home)
    const entry = {
      options: { id: 'session-query-sqlite', name: '@deepseek-ai/dsh-session-query-sqlite', config: { path: ':memory:', openAt: 'never' } },
      fiber: { config: { path: ':memory:', openAt: 'never' } as Record<string, unknown> },
    }
    const edit = vi.fn(async () => { throw new Error('must not hot-reload session-query-sqlite') })
    const fakeCtx = {
      get: (key: string) => key === 'sessionQuery' ? {} : key === 'configEditor' ? { entries: () => [entry], edit } : undefined,
      loader: { entries: () => [entry] },
    } as unknown as Context

    expect(isSessionSearchEnabled(fakeCtx)).toBe(false)
    expect(readSessionSearchStatus(fakeCtx)).toEqual({
      available: true, enabled: false, activeEnabled: false, restartRequired: false, configurable: true, openAt: 'never', path: ':memory:',
    })

    // Enabling while live openAt is 'never' saves preference for next boot without hot-reloading.
    const enabled = await setSessionSearchEnabled(fakeCtx, true)
    expect(edit).not.toHaveBeenCalled()
    expect(readSessionSearchPreference()).toBe(true)
    expect(enabled).toEqual({
      available: true, enabled: true, activeEnabled: false, restartRequired: true, configurable: true, openAt: 'never', path: ':memory:',
    })
    // Keep search hidden until restart actually opens SQLite.
    expect(isSessionSearchEnabled(fakeCtx)).toBe(false)

    // After restart (simulated by live openAt becoming 'first-search'), search is active and no restart is needed.
    entry.options.config.openAt = 'first-search'
    entry.fiber.config.openAt = 'first-search'
    expect(readSessionSearchStatus(fakeCtx)).toEqual({
      available: true, enabled: true, activeEnabled: true, restartRequired: false, configurable: true, openAt: 'first-search', path: ':memory:',
    })
    expect(isSessionSearchEnabled(fakeCtx)).toBe(true)

    // Disabling while live openAt is 'first-search' hides search immediately without hot-reloading.
    const disabled = await setSessionSearchEnabled(fakeCtx, false)
    expect(edit).not.toHaveBeenCalled()
    expect(readSessionSearchPreference()).toBe(false)
    expect(disabled).toEqual({
      available: true, enabled: false, activeEnabled: true, restartRequired: true, configurable: true, openAt: 'first-search', path: ':memory:',
    })
    expect(isSessionSearchEnabled(fakeCtx)).toBe(false)
  })

  it('degrades gracefully on profiles without sessionQuery or older DSH versions without openAt', async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh-together-session-search-'))
    vi.stubEnv('DSH_HOME', home)
    const noQuery = { get: () => undefined, loader: { entries: () => [] } } as unknown as Context
    expect(readSessionSearchStatus(noQuery)).toEqual({
      available: false, enabled: false, activeEnabled: false, restartRequired: false, configurable: false, reason: 'no-session-query',
    })

    const legacySqlite = {
      options: { id: 'session-query-sqlite', name: '@deepseek-ai/dsh-session-query-sqlite', config: { path: ':memory:' } },
      fiber: { config: { path: ':memory:' } },
    }
    const oldDsh = {
      get: (key: string) => key === 'sessionQuery' ? {} : undefined,
      loader: { entries: () => [legacySqlite] },
    } as unknown as Context
    expect(readSessionSearchStatus(oldDsh)).toEqual({
      available: true, enabled: true, activeEnabled: true, restartRequired: false, configurable: false, reason: 'unsupported-dsh-version', path: ':memory:',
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
