import { describe, expect, it } from 'vitest'
import type { HarnessEvent } from '../src/contracts.ts'
import { CodexContextObserver, completedCompactionItem } from '../src/providers/codex-context.ts'
import { protocolTurn } from './native-context-fixture.ts'
import { NativeContextStore, nativeContextStatus } from '../src/native-context.ts'

const usage = (inputTokens: unknown, turnId = 'turn') => ({ threadId: 'thread', turnId,
  tokenUsage: { last: { inputTokens, cachedInputTokens: 40 }, total: { inputTokens: 1000 }, modelContextWindow: 2000 } })
const compact = (id = 'compact') => ({ threadId: 'thread', turnId: 'turn', item: { type: 'contextCompaction', id } })
const legacy = { threadId: 'thread', turnId: 'turn' }
function observer() {
  const events: HarnessEvent[] = []
  const subject = new CodexContextObserver(event => events.push(event))
  subject.start(); subject.confirm('thread', 'turn')
  return { events, subject, send: (method: string, params: Record<string, unknown>) => subject.observe(method, params, 'thread') }
}

describe('Codex context observation', () => {
  it('takes last input including cache once, independently of a non-monotonic billing total', () => {
    const f = observer()
    for (const value of [100, 90, 0]) f.send('thread/tokenUsage/updated', usage(value))
    expect(f.events.map(event => 'contextTokens' in event ? event.contextTokens : null)).toEqual([100, 90, 0])
    expect(f.events[0]).toMatchObject({ contextWindow: 2000 })
  })
  it.each([NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '100', null, undefined])('rejects malformed input %s', value => {
    const f = observer(); f.send('thread/tokenUsage/updated', usage(value)); expect(f.events).toEqual([])
  })
  it('requires confirmed thread and turn, ignoring resume replay and wrong turn/started', () => {
    const f = observer()
    f.send('thread/tokenUsage/updated', usage(30, 'other'))
    f.send('thread/tokenUsage/updated', { ...usage(30), threadId: 'other' })
    f.send('thread/tokenUsage/updated', { ...usage(30), turnId: undefined })
    f.send('turn/started', { threadId: 'thread', turn: { id: 'other' } })
    expect(f.events).toEqual([])
  })
  it.each(['legacy-first', 'modern-first'])('pairs duplicate completion reports without invalidating an intervening sample: %s', order => {
    const f = observer()
    f.send(order === 'legacy-first' ? 'thread/compacted' : 'item/completed', order === 'legacy-first' ? legacy : compact())
    f.send('thread/tokenUsage/updated', usage(30))
    f.send(order === 'legacy-first' ? 'item/completed' : 'thread/compacted', order === 'legacy-first' ? compact() : legacy)
    f.send('thread/compacted', legacy)
    f.send('item/completed', compact())
    expect(f.events.map(event => 'state' in event && event.state)).toEqual(['compacted', 'sample'])
    f.send('item/completed', compact('second'))
    expect(f.events.at(-1)).toMatchObject({ state: 'compacted' })
    expect(f.events).toHaveLength(3)
  })
  it('rejects failed and malformed completions but retains manual old-server success', () => {
    const f = observer()
    for (const item of [{ type: 'contextCompaction' }, { ...compact().item, id: '' }, { ...compact().item, status: 'failed' }, { ...compact().item, error: {} }]) {
      f.send('item/completed', { ...legacy, item })
    }
    expect(f.events).toEqual([])
    expect(completedCompactionItem({ type: 'contextCompaction' }, false)).toBe(true)
    expect(completedCompactionItem({ type: 'contextCompaction', status: 'failed' }, false)).toBe(false)
  })
  it('buffers in order before confirmation and discards wrong early turn samples', () => {
    const events: HarnessEvent[] = []; const subject = new CodexContextObserver(event => events.push(event))
    subject.observe('thread/tokenUsage/updated', usage(999), 'thread')
    subject.start()
    subject.observe('thread/tokenUsage/updated', usage(111, 'wrong'), 'thread')
    subject.observe('thread/compacted', legacy, 'thread')
    subject.observe('thread/tokenUsage/updated', usage(22), 'thread')
    subject.observe('item/completed', compact(), 'thread')
    expect(events).toEqual([])
    subject.confirm('thread', 'turn')
    expect(events).toMatchObject([{ state: 'compacted' }, { state: 'sample', contextTokens: 22 }])
  })
  it('bounds early telemetry and hides overflow instead of publishing a stale sample', () => {
    const events: HarnessEvent[] = []; const subject = new CodexContextObserver(event => events.push(event))
    subject.start()
    for (let i = 0; i < 300; i++) subject.observe('thread/tokenUsage/updated', usage(i), 'thread')
    subject.confirm('thread', 'turn')
    expect(events).toHaveLength(257)
    expect(events.at(-1)).toMatchObject({ state: 'unknown' })
  })
  it.each([undefined, 0, -1, NaN, Infinity, '2000'])('omits invalid/absent windows: %s', window => {
    const f = observer(); const params = usage(10); params.tokenUsage.modelContextWindow = window as number
    f.send('thread/tokenUsage/updated', params)
    expect(f.events).toEqual([{ type: 'native-context', threadId: 'thread', state: 'sample', contextTokens: 10 }])
  })
  it('does not propagate a telemetry consumer error', () => {
    const subject = new CodexContextObserver(() => { throw new Error('telemetry only') })
    subject.start(); subject.confirm('thread', 'turn')
    expect(() => subject.observe('thread/tokenUsage/updated', usage(1), 'thread')).not.toThrow()
  })
})

describe('native context memory', () => {
  it('preserves the actual protocol billing cursor while newer context samples replace one another', async () => {
    const events: HarnessEvent[] = []
    const billing = await protocolTurn(event => events.push(event))
    expect(billing.take()).toEqual({ inputTokens: 90, cacheReadTokens: 10, outputTokens: 2 })
    expect(billing.take()).toBeUndefined()
    expect(events.filter(event => event.type === 'native-context')).toMatchObject([
      { state: 'sample', contextTokens: 100 }, { state: 'compacted' }, { state: 'sample', contextTokens: 25 },
    ])
  })
  it('hides samples for another route/thread, rewind and fork; ordinary starts keep samples', async () => {
    const session = { id: 'session', seq: 5 } as unknown as import('@deepseek-ai/dsh-session').Session
    const store = new NativeContextStore()
    await protocolTurn(event => { if (event.type === 'native-context') store.accept(session, event) })
    expect(store.view(session, 'codex', 'thread')).toMatchObject({ state: 'sample', contextTokens: 25 })
    expect(store.view(session, 'dsh', 'thread').state).toBe('unknown')
    expect(store.view(session, 'codex', 'other').state).toBe('unknown')
    expect(store.view({ ...session } as never, 'codex', 'thread').state).toBe('unknown')
    Object.assign(session, { seq: 4 }); expect(store.view(session, 'codex', 'thread').state).toBe('unknown')
    Object.assign(session, { seq: 6 }); expect(store.view(session, 'codex', 'thread').state).toBe('unknown')
    store.invalidate(session); expect(store.view(session, 'codex', 'thread').state).toBe('unknown')
  })
  it('updates memory without touching the Session log', async () => {
    const session = { id: 'session', seq: 1, append: () => { throw Error('unexpected log write') } } as never
    const store = new NativeContextStore()
    await protocolTurn(event => { if (event.type === 'native-context') store.accept(session, event) })
    expect(store.view(session, 'codex', 'thread')).toMatchObject({ state: 'sample', contextTokens: 25, compactionObserved: true })
    expect(nativeContextStatus(store.view(session, 'codex', 'thread'))).toContain('Compaction observed')
  })
})
