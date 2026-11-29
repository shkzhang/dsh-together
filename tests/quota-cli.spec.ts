/** Replay official quota commands without reading accounts or opening a socket. */
import { existsSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { beforeEach, expect, it, vi } from 'vitest'
import { readStandaloneCliQuota } from '../src/providers/quota-cli.ts'

const { mockHttpGet } = vi.hoisted(() => ({ mockHttpGet: vi.fn() }))
vi.mock('node:http', () => ({ get: (...args: readonly unknown[]) => mockHttpGet(...args) }))
beforeEach(() => { mockHttpGet.mockReset() })

function fixture(onSpawn: (spec: SubprocessSpawnSpec, stdin: PassThrough, stdout: PassThrough) => void) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const terminate = vi.fn(() => { stdin.end(); stdout.end() })
  const waitForExit = vi.fn(async () => true)
  const child: SubprocessHandle = {
    stdin, stdout, stderr: undefined, control: undefined, collected: {},
    done: Promise.resolve({ exitCode: 0, signal: null }), terminate, waitForExit,
  }
  const spawn = vi.fn((spec: SubprocessSpawnSpec) => { onSpawn(spec, stdin, stdout); return child })
  const ctx = { subprocess: { spawn } } as Context
  const controller = new AbortController()
  const config = { disposeGraceMs: 50, env: { TEST_FLAG: 'present' } }
  return { spawn, terminate, waitForExit, controller,
    read: (product: 'copilot' | 'opencode') => readStandaloneCliQuota(ctx, product, product, config, controller.signal) }
}

function serveCopilot(protocolVersion: number, stdin: PassThrough, stdout: PassThrough, methods: string[]) {
  let frame = Buffer.alloc(0)
  stdin.on('data', (chunk: Buffer) => {
    frame = Buffer.concat([frame, chunk])
    const headerEnd = frame.indexOf('\r\n\r\n')
    if (headerEnd < 0) return
    const length = Number(/Content-Length: (\d+)/iu.exec(frame.subarray(0, headerEnd).toString())?.[1])
    const end = headerEnd + 4 + length
    if (frame.length < end) return
    const request = JSON.parse(frame.subarray(headerEnd + 4, end).toString())
    frame = frame.subarray(end)
    methods.push(request.method)
    const result = request.method === 'connect' ? { ok: true, protocolVersion }
      : { quotaSnapshots: { chat: { hasQuota: true, remainingPercentage: 80 } } }
    const body = JSON.stringify({ jsonrpc: '2.0', id: request.id, result })
    stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  })
}

it('uses the Copilot SDK v3 framing without opening a session or sending a prompt', async () => {
  const methods: string[] = []
  const f = fixture((_spec, stdin, stdout) => serveCopilot(3, stdin, stdout, methods))
  await expect(f.read('copilot')).resolves.toEqual({ windows: [{ label: 'chat', usedPercent: 20 }] })
  expect(methods).toEqual(['connect', 'account.getQuota'])
  expect(f.spawn.mock.calls[0]?.[0].argv).toEqual(['copilot', '--server', '--stdio', '--no-auto-update'])
  expect(f.waitForExit).toHaveBeenCalledOnce()
  expect(existsSync(f.spawn.mock.calls[0]![0].cwd)).toBe(false)
})

it('does not send an account request on an unsupported Copilot protocol', async () => {
  const methods: string[] = []
  const f = fixture((_spec, stdin, stdout) => serveCopilot(99, stdin, stdout, methods))
  await expect(f.read('copilot')).rejects.toThrow('Unsupported Copilot SDK protocol')
  expect(methods).toEqual(['connect'])
  expect(f.terminate).toHaveBeenCalledOnce()
  expect(f.waitForExit).toHaveBeenCalledOnce()
})

it('runs OpenCode on a private loopback lease and only requests local usage limits', async () => {
  mockHttpGet.mockImplementation((_options, respond) => {
    const response = Object.assign(new PassThrough(), { statusCode: 200 })
    respond(response)
    response.end(JSON.stringify({ data: { go: { rolling: { percent: 12, resetsAt: 1_796_000_000_000 } } } }))
    return response
  })
  const f = fixture((_spec, _stdin, stdout) => { stdout.write('{"url":"http://127.0.'); stdout.write('0.1:2045"}\n') })
  await expect(f.read('opencode')).resolves.toEqual({ windows: [
    { label: 'OpenCode Go', minutes: 300, usedPercent: 12, resetsAt: 1_796_000_000_000 },
  ] })
  const spec = f.spawn.mock.calls[0]![0]
  expect(spec.argv).toEqual(['opencode', 'serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'])
  expect(spec.env?.OPENCODE_PASSWORD).toMatch(/^[A-Za-z0-9_-]{43}$/u)
  expect(mockHttpGet).toHaveBeenCalledExactlyOnceWith({ host: '127.0.0.1', port: 2045, path: '/api/experimental/usage/limits',
    auth: `opencode:${spec.env?.OPENCODE_PASSWORD}`, agent: false, signal: f.controller.signal }, expect.any(Function))
  expect(f.waitForExit).toHaveBeenCalledOnce()
})

it.each(['http://example.com:2045', 'http://127.0.0.1:2045/path', 'http://127.0.0.1:65536'])(
  'does not contact an invalid OpenCode lease: %s', async url => {
    const f = fixture((_spec, _stdin, stdout) => { stdout.write(`${JSON.stringify({ url })}\n`) })
    await expect(f.read('opencode')).rejects.toThrow('Invalid OpenCode local server address')
    expect(mockHttpGet).not.toHaveBeenCalled()
    expect(f.waitForExit).toHaveBeenCalledOnce()
  },
)

it.each(['copilot', 'opencode'] as const)('terminates a silent %s quota process on cancellation', async product => {
  const f = fixture(() => { queueMicrotask(() => f.controller.abort(new Error('fixture deadline'))) })
  await expect(f.read(product)).rejects.toThrow()
  expect(mockHttpGet).not.toHaveBeenCalled()
  expect(f.waitForExit).toHaveBeenCalledOnce()
  expect(existsSync(f.spawn.mock.calls[0]![0].cwd)).toBe(false)
})
