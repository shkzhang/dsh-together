import { afterEach, describe, expect, it, vi } from 'vitest'
import { AutoQuota } from '../src/auto-quota.ts'
import { NativeQuotaCache, type NativeQuota, type QuotaValues } from '../src/native-quota.ts'
import type { ExternalHarnessId, HarnessProvider } from '../src/contracts.ts'

const ready = { status: 'ready', observedAt: 1, windows: [{ usedPercent: 20 }] } as const
function fixture() {
  const refresh = vi.fn(async (_signal: AbortSignal) => {})
  const other = vi.fn(async () => {})
  const read = vi.fn(async (): Promise<NativeQuota> => ready)
  const enabled = vi.fn(() => true)
  const providers = new Map<ExternalHarnessId, Pick<HarnessProvider, 'readQuota' | 'refreshOAuthQuota'>>([
    ['codex', { readQuota: read, refreshOAuthQuota: refresh }],
    ['claude', { readQuota: async () => ready, refreshOAuthQuota: other }],
    ['zcode', { readQuota: read }],
  ])
  const scheduler = new AutoQuota(providers, enabled, (_id, work) => work())
  return { scheduler, read, refresh, other, enabled }
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('automatic quota', () => {
  it('does not probe disabled, unsupported, unavailable, empty or refreshing accounts', async () => {
    const { scheduler, enabled, refresh, read } = fixture()
    enabled.mockReturnValue(false)
    await scheduler.request('codex')
    enabled.mockReturnValue(true)
    await scheduler.request('zcode')
    expect(read).not.toHaveBeenCalled()
    for (const value of [{ status: 'not-loaded' }, { status: 'unavailable' }, { ...ready, windows: [] }, { ...ready, refreshing: true }] as const) {
      read.mockResolvedValueOnce(value)
      await scheduler.request('codex')
    }
    expect(refresh).not.toHaveBeenCalled()
  })

  it('counts completed turns per Harness, coalesces callers and resets across switches', async () => {
    vi.useFakeTimers()
    const { scheduler, refresh, other } = fixture()
    for (let i = 0; i < 4; i++) scheduler.used('codex')
    scheduler.used('claude')
    await vi.advanceTimersByTimeAsync(0)
    expect(refresh).not.toHaveBeenCalled()
    scheduler.used('codex')
    await vi.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledOnce()
    expect(other).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(299_999)
    await scheduler.request('codex')
    expect(refresh).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    await Promise.all([scheduler.request('codex'), scheduler.request('codex')])
    expect(refresh).toHaveBeenCalledTimes(2)
    scheduler.forget('codex')
    await scheduler.request('codex')
    expect(refresh).toHaveBeenCalledTimes(3)
  })

  it('draws a fresh delay, honors live settings and disposes outstanding work', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValue(0.5)
    const { scheduler, refresh, enabled } = fixture()
    const stop = scheduler.start()
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1)
    expect(refresh).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(refresh).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(22.5 * 60_000 - 1)
    expect(refresh).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(refresh).toHaveBeenCalledTimes(2)
    enabled.mockReturnValue(false)
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    stop()
    expect(refresh.mock.calls[0]?.[0].aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('does not lose the previous result on failure or overwrite a newer manual probe or account', async () => {
    const cache = new NativeQuotaCache()
    const signal = new AbortController().signal
    await cache.collect(async () => ready, signal)
    await cache.refresh(async () => ({ windows: [] }), signal)
    await expect(cache.refresh(async () => { throw Error('offline') }, signal)).rejects.toThrow('offline')
    expect(await cache.read()).toMatchObject({ windows: ready.windows })
    for (const switched of [false, true]) {
      const response = Promise.withResolvers<QuotaValues>()
      const attempt = cache.refresh(() => response.promise, signal)
      if (switched) await cache.forget()
      else await cache.collect(async () => ({ windows: [{ usedPercent: 42 }] }), signal)
      response.resolve({ windows: [{ usedPercent: 90 }] })
      await attempt
      expect(await cache.read()).toMatchObject(switched ? { status: 'not-loaded' } : { windows: [{ usedPercent: 42 }] })
    }
  })
})
