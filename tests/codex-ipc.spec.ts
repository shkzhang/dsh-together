import { describe, expect, it } from 'vitest'
import {
  CodexIpcClient,
  decodeIpcFrame,
  encodeIpcFrame,
  type CodexIpcStream,
} from '../src/providers/codex-ipc.ts'

/** One request the fake router received, in the router's own framing. */
interface RouterRequest {
  readonly type: string
  readonly requestId: string
  readonly sourceClientId: string
  readonly version: number
  readonly method: string
  readonly params: Record<string, unknown>
}

interface RouterAnswer {
  readonly resultType?: 'success' | 'error'
  readonly result?: unknown
  readonly error?: unknown
  readonly handledByClientId?: string
}

/**
 * Stand-in for the desktop router's connection: it decodes the client's frames,
 * answers the handshake itself, and hands every other request to the test's
 * answer function. A real unix socket is unnecessary here and would couple
 * these tests to a bindable filesystem.
 */
class FakeRouterStream implements CodexIpcStream {
  readonly requests: RouterRequest[] = []
  answer: (request: RouterRequest, attempt: number) => RouterAnswer =
    () => ({ resultType: 'success', result: {} })
  /** Handshake payload; tests replace it to exercise a router that names no client. */
  handshake: unknown = { clientId: 'fake-follower' }
  private pending = Buffer.alloc(0)
  private readonly listeners: Record<'data' | 'error' | 'close', ((value: never) => void)[]> = {
    data: [], error: [], close: [],
  }

  write(chunk: Buffer): void {
    this.pending = Buffer.concat([this.pending, chunk])
    for (;;) {
      const decoded = decodeIpcFrame(this.pending)
      if (decoded === undefined) return
      this.pending = decoded.rest
      const request = decoded.frame as unknown as RouterRequest
      const attempt = this.requests.filter(entry => entry.method === request.method).length + 1
      this.requests.push(request)
      if (request.method === 'initialize') {
        this.reply(request.requestId, { resultType: 'success', result: this.handshake })
        continue
      }
      this.reply(request.requestId, this.answer(request, attempt))
    }
  }

  on(event: 'data' | 'error' | 'close', listener: (value: never) => void): this {
    this.listeners[event].push(listener)
    return this
  }

  destroy(): void {
    // Nothing to release: the fake owns no operating-system resource.
  }

  /** Deliver one response frame to the client under test. */
  reply(requestId: string, answer: RouterAnswer): void {
    const payload = encodeIpcFrame({ type: 'response', requestId, ...answer })
    for (const listener of this.listeners.data) listener(payload as never)
  }

  /** Deliver one response split across two reads, as a socket may. */
  replyInPieces(requestId: string, answer: RouterAnswer): void {
    const payload = encodeIpcFrame({ type: 'response', requestId, ...answer })
    const head = payload.subarray(0, 3)
    const tail = payload.subarray(3)
    for (const listener of this.listeners.data) listener(head as never)
    for (const listener of this.listeners.data) listener(tail as never)
  }
}

const TURN = { input: [{ type: 'text', text: 'hello', text_elements: [] }], cwd: '/workspace', text: 'hello' }

describe('Codex IPC framing', () => {
  it('round-trips one length-prefixed JSON frame', () => {
    const encoded = encodeIpcFrame({ type: 'request', method: 'initialize' })
    expect(encoded.readUInt32LE(0)).toBe(encoded.length - 4)
    const decoded = decodeIpcFrame(encoded)
    expect(decoded?.frame).toEqual({ type: 'request', method: 'initialize' })
    expect(decoded?.rest.length).toBe(0)
  })

  it('waits for the whole frame before decoding it', () => {
    const encoded = encodeIpcFrame({ type: 'response', requestId: 'a' })
    expect(decodeIpcFrame(encoded.subarray(0, 5))).toBeUndefined()
    expect(decodeIpcFrame(encoded)?.frame).toMatchObject({ requestId: 'a' })
  })

  it('rejects a frame whose declared length is impossible', () => {
    const broken = Buffer.alloc(8)
    broken.writeUInt32LE(0, 0)
    expect(() => decodeIpcFrame(broken)).toThrow(/invalid frame length/u)
  })
})

describe('CodexIpcClient', () => {
  it('hands the router the handshake it expects', async () => {
    const stream = new FakeRouterStream()
    const client = await CodexIpcClient.attach(stream)
    expect(stream.requests[0]).toMatchObject({
      type: 'request',
      version: 0,
      method: 'initialize',
      params: { clientType: 'dsh-federated-harness' },
    })
    expect(stream.requests[0]?.requestId.length).toBeGreaterThan(0)
    client.close()
  })

  it('starts a turn with the envelope versions owners accept', async () => {
    const stream = new FakeRouterStream()
    const client = await CodexIpcClient.attach(stream)
    try {
      await client.startTurn('thread-1', { ...TURN, model: 'gpt-test', effort: 'high' })
      const request = stream.requests.find(entry => entry.method === 'thread-follower-start-turn')
      expect(request?.version).toBe(2)
      expect(request?.sourceClientId).toBe('fake-follower')
      expect(request?.params.conversationId).toBe('thread-1')
      expect(request?.params.turnStartParams).toMatchObject({
        input: [{ type: 'text', text: 'hello' }],
        cwd: '/workspace',
        model: 'gpt-test',
        effort: 'high',
      })
      expect(request?.params.turnStart).toMatchObject({
        request: { threadId: 'thread-1', model: 'gpt-test' },
        context: { inheritThreadSettings: true },
      })
    } finally {
      client.close()
    }
  })

  it('steers an active turn with the workspace the owner reads', async () => {
    const stream = new FakeRouterStream()
    const client = await CodexIpcClient.attach(stream)
    try {
      await client.steerTurn('thread-1', { ...TURN, text: 'keep going' })
      const request = stream.requests.find(entry => entry.method === 'thread-follower-steer-turn')
      expect(request?.version).toBe(1)
      expect(request?.params).toMatchObject({
        conversationId: 'thread-1',
        input: [{ type: 'text', text: 'hello' }],
        restoreMessage: {
          text: 'keep going',
          cwd: '/workspace',
          context: { workspaceRoots: ['/workspace'], prompt: 'keep going' },
        },
      })
      expect(String(request?.params.clientUserMessageId).length).toBeGreaterThan(0)
    } finally {
      client.close()
    }
  })

  it('interrupts by naming the expected turn', async () => {
    const stream = new FakeRouterStream()
    const client = await CodexIpcClient.attach(stream)
    try {
      await client.interruptTurn('thread-1', 'turn-9')
      const request = stream.requests.find(entry => entry.method === 'thread-follower-interrupt-turn')
      expect(request?.version).toBe(4)
      expect(request?.params).toMatchObject({
        conversationId: 'thread-1',
        mode: 'user-stop',
        expectedTurnId: 'turn-9',
      })
    } finally {
      client.close()
    }
  })

  it('retries while the router reports no live owner', async () => {
    const stream = new FakeRouterStream()
    stream.answer = (_request, attempt) => attempt === 1
      ? { resultType: 'error', error: { code: 'no-client-found' } }
      : { resultType: 'success', result: { ok: true }, handledByClientId: 'desktop' }
    const client = await CodexIpcClient.attach(stream)
    try {
      await client.startTurn('thread-1', TURN)
      expect(stream.requests.filter(entry => entry.method === 'thread-follower-start-turn')).toHaveLength(2)
    } finally {
      client.close()
    }
  })

  it('surfaces an owner refusal instead of retrying it', async () => {
    const stream = new FakeRouterStream()
    stream.answer = () => ({ resultType: 'error', error: 'thread is not steerable' })
    const client = await CodexIpcClient.attach(stream)
    try {
      await expect(client.startTurn('thread-1', TURN)).rejects.toThrow(/not steerable/u)
      expect(stream.requests.filter(entry => entry.method === 'thread-follower-start-turn')).toHaveLength(1)
    } finally {
      client.close()
    }
  })

  it('assembles a response that arrives in pieces', async () => {
    const stream = new FakeRouterStream()
    const client = await CodexIpcClient.attach(stream)
    try {
      const pending = client.startTurn('thread-1', TURN)
      const request = stream.requests.find(entry => entry.method === 'thread-follower-start-turn')
      stream.replyInPieces(String(request?.requestId), { resultType: 'success', result: {} })
      await expect(pending).resolves.toBeUndefined()
    } finally {
      client.close()
    }
  })

  it('refuses a handshake that names no client', async () => {
    const stream = new FakeRouterStream()
    stream.handshake = {}
    await expect(CodexIpcClient.attach(stream)).rejects.toThrow(/client id/u)
  })
})
