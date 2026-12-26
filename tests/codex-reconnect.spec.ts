import { Readable, Writable } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CodexManagedProvider, type CodexProviderConfig } from '../src/providers/codex.ts'
import type { HarnessEvent, HarnessTurnRequest } from '../src/contracts.ts'

let codexTestHome: string
const children: SubprocessHandle[] = []

beforeEach(async () => { codexTestHome = await mkdtemp(join(tmpdir(), 'federated-codex-reconnect-')) })
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.stdin?.destroy()
    child.stdout?.destroy()
    child.stderr?.destroy()
  }
  await rm(codexTestHome, { recursive: true, force: true })
})

/** One JSON-RPC frame the fake app-server received on stdin. */
interface WrittenRequest {
  readonly id?: number
  readonly method?: string
  readonly params?: unknown
}

/** Assemble the handle around streams this fake owns; the provider reads only these members. */
function handle(stdout: Readable, stderr: Readable, stdin: Writable): SubprocessHandle {
  const child = {
    stdin,
    stdout,
    stderr,
    done: Promise.resolve({ exitCode: 0, signal: null } as SubprocessOutcome),
    terminate: () => {},
    waitForExit: async () => true,
  } as unknown as SubprocessHandle
  children.push(child)
  return child
}

/**
 * A fake app-server that resumes one thread, starts a turn, and then answers
 * every later `thread/turns/list` with a JSON-RPC error — the app-server is
 * alive but its stream is gone, which is what triggers a reconnect.
 */
function stallingChild(initializations: unknown[] = []): SubprocessHandle {
  const stdout = new Readable({ read() {} })
  const stderr = new Readable({ read() {} })
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      const line = String(chunk)
      if (line.trim() === '') {
        callback()
        return
      }
      const message = JSON.parse(line) as WrittenRequest
      if (message.method === 'initialize') {
        initializations.push(message.params)
        stdout.push(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { userAgent: 'fake' } })}\n`)
      } else if (message.method === 'thread/resume') {
        stdout.push(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { thread: { id: 'thread-1', model: 'gpt-test' } } })}\n`)
      } else if (message.method === 'turn/start') {
        stdout.push(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { turn: { id: 'turn-1' } } })}\n`)
        // The first connection sees the usage, the successor sees the item.
        stdout.push(`${JSON.stringify({
          jsonrpc: '2.0', method: 'thread/tokenUsage/updated',
          params: { threadId: 'thread-1', turnId: 'turn-1', tokenUsage: { last: { inputTokens: 10, outputTokens: 7 } } },
        })}\n`)
      } else if (message.method === 'thread/turns/list') {
        stdout.push(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'record unavailable' } })}\n`)
      }
      callback()
    },
  })
  return handle(stdout, stderr, stdin)
}

/**
 * The reconnected app-server: the same thread, whose record now holds the turn
 * the lost stream never delivered, settled.
 */
function recoveredChild(initializations: unknown[] = []): SubprocessHandle {
  const stdout = new Readable({ read() {} })
  const stderr = new Readable({ read() {} })
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      const line = String(chunk)
      if (line.trim() === '') {
        callback()
        return
      }
      const message = JSON.parse(line) as WrittenRequest
      if (message.method === 'initialize') {
        initializations.push(message.params)
        stdout.push(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { userAgent: 'fake' } })}\n`)
      } else if (message.method === 'thread/resume') {
        stdout.push(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { thread: { id: 'thread-1', model: 'gpt-test' } } })}\n`)
      } else if (message.method === 'thread/turns/list') {
        stdout.push(`${JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            data: [{
              id: 'turn-1',
              status: 'completed',
              items: [{ id: 'item-1', type: 'agentMessage', phase: 'final_answer', text: 'finished while quiet' }],
            }],
          },
        })}\n`)
      }
      callback()
    },
  })
  return handle(stdout, stderr, stdin)
}

/** Minimal host face the provider reads: the subprocess seam and a logger. */
function host(children: readonly SubprocessHandle[], specs: SubprocessSpawnSpec[]): Context {
  const queue = [...children]
  return {
    subprocess: {
      spawn: (spec: SubprocessSpawnSpec) => {
        specs.push(spec)
        return queue.shift() as SubprocessHandle
      },
    },
    logger: { warn: () => {}, debug: () => {}, info: () => {} },
  } as unknown as Context
}

function turnRequest(overrides: Partial<HarnessTurnRequest> = {}): HarnessTurnRequest {
  return {
    cwd: '/mirror',
    prompt: 'continue',
    images: [],
    mode: 'default',
    permission: { sandbox: 'read-only', approval: 'ask', network: false, autoApprove: false },
    interaction: { approve: async () => true, ask: async () => ({ selected: [] }) },
    signal: new AbortController().signal,
    emit: (_event: HarnessEvent) => {},
    binding: { nativeSessionId: 'thread-1', cursor: 0, updatedAt: '2026-09-14T00:00:00.000Z' },
    remoteMcp: { command: '/usr/bin/node', args: ['/plugins/dsh-remote-ssh/lib/mcp-server.js', '/mirror'] },
    ...overrides,
  } as unknown as HarnessTurnRequest
}

describe('Codex reconnect keeps the remote MCP server', () => {
  it('respawns the app-server with the -c MCP overrides after the stream is lost', async () => {
    const specs: SubprocessSpawnSpec[] = []
    const initializations: unknown[] = []
    const stdout = 'codex-cli 0.123.4\n'
    const versionProbe: SubprocessHandle = {
      stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
      collected: { stdout: { readFrom: () => ({ text: stdout, nextOffset: stdout.length, lossy: false }) } },
      done: Promise.resolve({ exitCode: 0, signal: null }),
      terminate: () => {}, waitForExit: async () => true,
    }
    const provider = new CodexManagedProvider(host([versionProbe, stallingChild(initializations), recoveredChild(initializations)], specs), {
      home: codexTestHome,
      launchMode: 'system',
      binaryPath: process.execPath,
      versionProbeTimeoutMs: 1_000,
      models: [],
      env: {},
      disposeGraceMs: 10,
      stallMs: 10,
      streamAttempts: 1,
      recoverPollMs: 5,
      recoverDeadlineMs: 2_000,
    } as CodexProviderConfig)
    const events: HarnessEvent[] = []
    const result = await provider.runTurn(turnRequest({ emit: event => { events.push(event) } }))
    expect(result.status).toBe('completed')
    expect(events.filter(event => event.type === 'assistant')).toMatchObject([
      { id: 'item-1', usage: { inputTokens: 10, outputTokens: 7 } },
    ])
    expect(specs.map(spec => spec.argv.slice(0, 2))).toEqual([
      [process.execPath, '--version'], [process.execPath, 'app-server'], [process.execPath, 'app-server'],
    ])
    expect(initializations).toEqual([0, 1].map(() => ({
      clientInfo: { name: 'codex-tui', version: '0.123.4' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })))
    for (const spec of specs.slice(1)) {
      expect(spec.argv).toContain('-c')
      expect(spec.argv.join(' ')).toContain('mcp_servers.dsh_remote_ssh.command=')
    }
  })

  it('keeps both spawns plain when the turn is not in a remote workspace', async () => {
    const specs: SubprocessSpawnSpec[] = []
    const provider = new CodexManagedProvider(host([stallingChild(), recoveredChild()], specs), {
      home: codexTestHome,
      launchMode: 'bundled',
      versionProbeTimeoutMs: 1_000,
      models: [],
      env: {},
      disposeGraceMs: 10,
      stallMs: 10,
      streamAttempts: 1,
      recoverPollMs: 5,
      recoverDeadlineMs: 2_000,
    } as CodexProviderConfig)
    await provider.runTurn(turnRequest({ remoteMcp: undefined }))
    expect(specs).toHaveLength(2)
    expect(specs[0]?.argv.some(arg => String(arg).includes('mcp_servers'))).toBe(false)
    expect(specs[1]?.argv.some(arg => String(arg).includes('mcp_servers'))).toBe(false)
  })

  it('settles the running turn after disposal and waits for child exit without reconnecting', async () => {
    const specs: SubprocessSpawnSpec[] = []
    const active = Promise.withResolvers<void>()
    const terminated = Promise.withResolvers<void>()
    const exited = Promise.withResolvers<SubprocessOutcome>()
    const child: SubprocessHandle = {
      ...stallingChild(),
      terminate: vi.fn(() => { terminated.resolve() }),
      waitForExit: async () => { await exited.promise; return true },
      done: exited.promise,
    }
    const provider = new CodexManagedProvider(host([child], specs), {
      home: codexTestHome,
      launchMode: 'bundled',
      versionProbeTimeoutMs: 1_000,
      models: [], env: {}, disposeGraceMs: 10,
      stallMs: 60_000, streamAttempts: 1, recoverPollMs: 5, recoverDeadlineMs: 2_000,
    })
    let settled = false
    let disposed = false
    const running = provider.runTurn(turnRequest({ steering: () => { active.resolve() } }))
      .then(result => { settled = true; return result })
    try {
      await active.promise
      const disposal = provider.dispose().then(() => { disposed = true })
      await terminated.promise
      await nextTurn()
      expect(disposed).toBe(false)
      expect(settled).toBe(false)
      exited.resolve({ exitCode: null, signal: 'SIGTERM' })
      await disposal
      await nextTurn()
      expect(settled).toBe(true)
      await expect(running).resolves.toMatchObject({ status: 'interrupted', binding: { turnId: 'turn-1' } })
      expect(specs).toHaveLength(1)
      await provider.dispose()
    } finally {
      exited.resolve({ exitCode: null, signal: 'SIGTERM' })
      await provider.dispose()
    }
  })
})
