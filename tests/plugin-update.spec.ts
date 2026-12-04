import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkPluginUpdate } from '../src/plugin-update.ts'
import { pluginReleaseSchema, pluginUpdateState } from '../src/plugin-update-contract.ts'

afterEach(() => { vi.restoreAllMocks() })

describe('Together release lookup', () => {
  it('queries the fixed public repository with the configured deadline', async () => {
    const controller = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      tag_name: 'v0.1.10', draft: false, prerelease: false, html_url: 'https://untrusted.example',
    })))
    expect(await checkPluginUpdate(4321, fetcher)).toEqual({ tag: 'v0.1.10' })
    expect(timeout).toHaveBeenCalledWith(4321)
    expect(fetcher).toHaveBeenCalledWith('https://api.github.com/repos/shkzhang/dsh-together/releases/latest', {
      signal: controller.signal, redirect: 'error', cache: 'no-store',
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-harness-together' },
    })
  })

  it.each([403, 404, 429, 503])('rejects HTTP %s instead of reporting no update', async status => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status }))
    await expect(checkPluginUpdate(1000, fetcher)).rejects.toThrow(`HTTP ${status}`)
  })

  it.each([
    {}, { tag_name: 'v1.0.0', draft: true, prerelease: false },
    { tag_name: 'v1.0.0-beta.1', draft: false, prerelease: true },
    { tag_name: 'https://untrusted.example', draft: false, prerelease: false },
    { tag_name: 'v01.2.3', draft: false, prerelease: false },
  ])('rejects malformed or non-stable release metadata %j', async body => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body)))
    await expect(checkPluginUpdate(1000, fetcher)).rejects.toThrow()
  })

  it('propagates network failures', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('offline'))
    await expect(checkPluginUpdate(1000, fetcher)).rejects.toThrow('offline')
  })

  it('keeps the deadline active while the response body is pending', async () => {
    const controller = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream({
      start(stream) {
        controller.signal.addEventListener('abort', () => { stream.error(controller.signal.reason) }, { once: true })
      },
    })))
    const checked = checkPluginUpdate(1000, fetcher)
    const rejection = expect(checked).rejects.toThrow('deadline')
    controller.abort(new Error('deadline'))
    await rejection
  })
})

describe('stable release comparison', () => {
  it.each([
    ['0.1.9', '0.1.10', 'available'], ['0.1.6', '0.2.0', 'available'],
    ['0.1.6', '1.0.0', 'available'], ['0.1.6', '0.1.6', 'current'],
    ['0.1.6', 'v0.1.6', 'current'], ['0.1.10', '0.1.9', 'ahead'],
    ['1.0.0', '0.99.99', 'ahead'],
  ])('compares %s with %s as %s', (current, latest, state) => {
    expect(pluginUpdateState(current, latest)).toBe(state)
  })

  it.each(['1.2', '1.2.3-rc.1', '1.2.3/path', '1.2.9007199254740992', '01.2.3'])('rejects invalid tag %s', tag => {
    expect(pluginReleaseSchema.safeParse({ tag }).success).toBe(false)
  })
})
