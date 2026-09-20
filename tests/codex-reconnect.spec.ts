import { Readable, Writable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { describe, expect, it } from 'vitest'
import { CodexManagedProvider, type CodexProviderConfig } from '../src/providers/codex.ts'
import type { HarnessEvent, HarnessTurnRequest } from '../src/contracts.ts'

/** One JSON-RPC frame the fake app-server received on stdin. */
interface WrittenRequest {
  readonly id?: number
  readonly method?: string
}

/** Assemble the handle around streams this fake owns; the provider reads only these members. */
function handle(stdout: Readable, stderr: Readable, stdin: Writable): SubprocessHandle {
  return {
    stdin,
    stdout,
    stderr,
    done: Promise.resolve({ exitCode: 0, signal: null } as SubprocessOutcome),
    terminate: () => {},
    waitForExit: async () => true,
  } as unknown as SubprocessHandle
}

/**
 * A fake app-server that resumes one thread, starts a turn, and then answers
 * every later `thread/turns/list` with a JSON-RPC error — the app-server is
 * alive but its stream is gone, which is what triggers a reconnect.
 */
function stallingChild(): SubprocessHandle {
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
        stdout.push(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { userAgent: 'fake' } })}\n`)
      } else if (message.method === 'thread/resume') {
        stdout.push(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { thread: { id: 'thread-1', model: 'gpt-test' } } })}\n`)
      } else if (message.method === 'turn/start') {
        stdout.push(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { turn: { id: 'turn-1' } } })}\n`)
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
function recoveredChild(): SubprocessHandle {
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
    const provider = new CodexManagedProvider(host([stallingChild(), recoveredChild()], specs), {
      models: [],
      env: {},
      disposeGraceMs: 10,
      stallMs: 10,
      streamAttempts: 1,
      recoverPollMs: 5,
      recoverDeadlineMs: 2_000,
    } as CodexProviderConfig)
    const result = await provider.runTurn(turnRequest())
    expect(result.status).toBe('completed')
    expect(specs).toHaveLength(2)
    // The first spawn carries the 方案2 overrides...
    expect(specs[0]?.argv).toContain('-c')
    expect(specs[0]?.argv.join(' ')).toContain('mcp_servers.dsh_remote_ssh.command=')
    // ...and the reconnect must carry them too: the resumed thread keeps its
    // remote tools only when the fresh app-server registers the server again.
    expect(specs[1]?.argv.join(' ')).toContain('mcp_servers.dsh_remote_ssh.command=')
  })

  it('keeps both spawns plain when the turn is not in a remote workspace', async () => {
    const specs: SubprocessSpawnSpec[] = []
    const provider = new CodexManagedProvider(host([stallingChild(), recoveredChild()], specs), {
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
})
