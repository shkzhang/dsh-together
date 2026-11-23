import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { installLightweightSessionReferences, resolveSessionMentions } from '../src/session-mentions.ts'
import { querySessions, sessionQueryDefinition, type SessionQuerySource } from '../src/session-query-tool.ts'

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
