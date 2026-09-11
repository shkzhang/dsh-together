/**
 * Client for the Codex desktop app's local IPC router. Every client on the
 * machine that shows a thread connects to `$CODEX_HOME/ipc/ipc.sock`, and the
 * router forwards a follower's control request to the one client that owns the
 * thread. That is how DSH drives a thread another Codex client already has
 * open, instead of competing for the app-server writer that guards the same
 * thread.
 * @module dsh-federated-harness/providers/codex-ipc
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConnection, type Socket } from 'node:net'

/** Frames larger than this are a protocol error, matching the desktop router's own guard. */
const MAX_FRAME_BYTES = 256 * 1024 * 1024

/** Method versions the router checks before forwarding a follower request. */
const METHOD_VERSIONS: Record<string, number> = {
  'thread-follower-start-turn': 2,
  'thread-follower-steer-turn': 1,
  'thread-follower-interrupt-turn': 4,
  'thread-follower-update-thread-settings': 1,
  'thread-follower-edit-last-user-turn': 2,
}

/** Client type the router exposes to owner clients during discovery. */
const CLIENT_TYPE = 'dsh-federated-harness'

/** Router clients answer in milliseconds; a slow answer means an unreachable owner. */
const REQUEST_TIMEOUT_MS = 15_000
const CONTROL_TIMEOUT_MS = 3_000

/**
 * `no-client-found` guarantees the router delivered nothing, so retrying is
 * safe while a rebuilt owner webview re-registers its handler.
 */
const OWNER_REBOUND_DELAYS_MS = [150, 300, 600, 1200, 2400]

/** One item inside a router frame that carries no useful payload. */
type JsonObject = Record<string, unknown>

/** One response frame the router returns for a request. */
export interface CodexIpcResponse {
  readonly resultType?: string
  readonly result?: unknown
  readonly error?: unknown
  readonly handledByClientId?: string
}

/** One user-input item the owner accepts for a follower-started turn. */
export type CodexIpcInput = JsonObject

/** Text plus images one follower-started turn carries. */
export interface CodexIpcTurnInput {
  readonly input: readonly CodexIpcInput[]
  readonly cwd: string
  readonly text: string
  readonly clientUserMessageId?: string
  readonly model?: string
  readonly effort?: string
}

/**
 * Resolve the IPC socket of the Codex installation this deployment talks to.
 * @param home - Configured `CODEX_HOME`, when the Bundle isolates one.
 * @returns The first existing candidate, else the modern path.
 */
export function codexIpcSocketPath(home?: string): string {
  const codexHome = home ?? process.env.CODEX_HOME ?? join(homedir(), '.codex')
  const primary = join(codexHome, 'ipc', 'ipc.sock')
  if (existsSync(primary)) return primary
  const legacy = join(tmpdir(), 'codex-ipc', `ipc-${String(process.getuid?.() ?? 0)}.sock`)
  return existsSync(legacy) ? legacy : primary
}

function errorText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return 'unknown router error'
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/** Encode one frame as the router's 4-byte little-endian length prefix plus JSON. */
export function encodeIpcFrame(payload: JsonObject): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  const head = Buffer.allocUnsafe(4)
  head.writeUInt32LE(body.length, 0)
  return Buffer.concat([head, body])
}

/**
 * Split one buffered frame off the head of `buffer`.
 * @param buffer - Bytes received so far.
 * @returns The parsed frame and the unconsumed remainder, or undefined while the frame is incomplete.
 * @throws {Error} when the declared length is outside the protocol's own bound.
 */
export function decodeIpcFrame(buffer: Buffer): { readonly frame: JsonObject; readonly rest: Buffer } | undefined {
  if (buffer.length < 4) return undefined
  const length = buffer.readUInt32LE(0)
  if (length === 0 || length > MAX_FRAME_BYTES) {
    throw new Error(`federated-harness: the Codex IPC router sent an invalid frame length ${String(length)}`)
  }
  if (buffer.length < 4 + length) return undefined
  const body = buffer.subarray(4, 4 + length)
  const parsed: unknown = JSON.parse(body.toString('utf8'))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('federated-harness: the Codex IPC router sent a frame that is not a JSON object')
  }
  return { frame: parsed as JsonObject, rest: buffer.subarray(4 + length) }
}

/** Byte stream the client writes frames to: a connected socket, or a test double. */
export interface CodexIpcStream {
  write(chunk: Buffer): unknown
  on(event: 'data', listener: (chunk: Buffer) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'close', listener: () => void): unknown
  destroy(): void
}

/** One request the router has not answered yet. */
interface PendingRequest {
  readonly resolve: (response: CodexIpcResponse) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
}

/**
 * Connected follower client. One instance serves one turn: the router binds
 * responses to the connection, so a closed client never receives a stale one.
 */
export class CodexIpcClient {
  private readonly pending = new Map<string, PendingRequest>()
  private buffer: Buffer = Buffer.alloc(0)
  private closed = false

  private constructor(
    private readonly socket: CodexIpcStream,
    private readonly clientId: string,
  ) {
    socket.on('data', (chunk: Buffer) => { this.receive(chunk) })
    socket.on('error', (error: Error) => { this.fail(error) })
    socket.on('close', () => { this.fail(new Error('the Codex IPC router closed the connection')) })
  }

  /**
   * Connect and complete the router handshake.
   * @param path - Socket path, normally from {@link codexIpcSocketPath}.
   * @returns The connected client.
   * @throws {Error} when the socket is missing, the handshake times out, or no client id comes back.
   */
  static async open(path: string): Promise<CodexIpcClient> {
    const socket = await new Promise<Socket>((resolve, reject) => {
      const connection = createConnection(path)
      const onError = (error: Error): void => {
        connection.destroy()
        reject(error)
      }
      connection.once('error', onError)
      connection.once('connect', () => {
        connection.removeListener('error', onError)
        resolve(connection)
      })
    })
    return await CodexIpcClient.attach(socket)
  }

  /**
   * Complete the router handshake over an established stream.
   * @param stream - Connected duplex byte stream.
   * @returns The connected client.
   * @throws {Error} when the handshake times out or returns no client id.
   */
  static async attach(stream: CodexIpcStream): Promise<CodexIpcClient> {
    const handshake = new CodexIpcClient(stream, 'initializing-client')
    const response = await handshake.send('initialize', { clientType: CLIENT_TYPE }, REQUEST_TIMEOUT_MS)
    const result = (response.result ?? {}) as JsonObject
    const clientId = typeof result.clientId === 'string' ? result.clientId : undefined
    if (clientId === undefined || clientId.length === 0) {
      handshake.close()
      throw new Error('federated-harness: the Codex IPC router did not return a client id')
    }
    return new CodexIpcClient(stream, clientId)
  }

  /**
   * Ask the thread's owner to start one turn.
   * @param threadId - Codex thread the owner has open.
   * @param turn - Input, workspace, and optional settings for that turn.
   * @throws {Error} when no owner answers or the owner refuses the request.
   */
  async startTurn(threadId: string, turn: CodexIpcTurnInput): Promise<void> {
    const turnParams: JsonObject = {
      input: [...turn.input],
      ...(turn.clientUserMessageId === undefined ? {} : { clientUserMessageId: turn.clientUserMessageId }),
      cwd: turn.cwd,
      ...(turn.model === undefined ? {} : { model: turn.model }),
      ...(turn.effort === undefined ? {} : { effort: turn.effort }),
    }
    // Two owner implementations share this method: the Electron host reads
    // `turnStartParams`, the newer webview reads the `turnStart` request and
    // context split. Sending both lets either owner run the turn.
    await this.control('thread-follower-start-turn', {
      conversationId: threadId,
      turnStartParams: turnParams,
      localTurnMetadata: { fileAttachmentCount: 0 },
      mcpAppModelContextAttachments: [],
      turnStart: {
        request: { threadId, ...turnParams },
        context: {
          localTurnMetadata: { fileAttachmentCount: 0 },
          attachments: [],
          commentAttachments: [],
          inheritThreadSettings: true,
          mcpAppModelContextAttachments: [],
        },
      },
    })
  }

  /**
   * Ask the thread's owner to fold one message into its running turn.
   * @param threadId - Codex thread the owner has open.
   * @param turn - Steering text and workspace.
   * @throws {Error} when no owner answers or the owner refuses the request.
   */
  async steerTurn(threadId: string, turn: CodexIpcTurnInput): Promise<void> {
    const id = turn.clientUserMessageId ?? randomUUID()
    await this.control('thread-follower-steer-turn', {
      conversationId: threadId,
      input: [...turn.input],
      clientUserMessageId: id,
      // The owner's steer handler reads the restored message's workspace, so
      // the follower has to describe it exactly as the desktop app does.
      restoreMessage: {
        id,
        text: turn.text,
        cwd: turn.cwd,
        createdAt: Date.now(),
        context: {
          workspaceRoots: [turn.cwd],
          collaborationMode: null,
          prompt: turn.text,
          commentAttachments: [],
        },
      },
    })
  }

  /**
   * Ask the thread's owner to stop its running turn.
   * @param threadId - Codex thread the owner has open.
   * @param turnId - Turn the caller believes is active, when it knows one.
   */
  async interruptTurn(threadId: string, turnId?: string): Promise<void> {
    await this.control('thread-follower-interrupt-turn', {
      conversationId: threadId,
      mode: 'user-stop',
      ...(turnId === undefined ? {} : { expectedTurnId: turnId }),
    })
  }

  /** Drop the connection and reject everything still waiting on it. */
  close(): void {
    this.fail(new Error('the Codex IPC client was closed'))
    this.socket.destroy()
  }

  /**
   * Send one control request, retrying only while the router reports that no
   * client is currently able to handle it.
   */
  private async control(method: string, params: JsonObject): Promise<CodexIpcResponse> {
    let response = await this.send(method, params, CONTROL_TIMEOUT_MS)
    for (const delay of OWNER_REBOUND_DELAYS_MS) {
      if (!noClientFound(response)) break
      await new Promise<void>(resolve => { setTimeout(resolve, delay).unref?.() })
      response = await this.send(method, params, CONTROL_TIMEOUT_MS)
    }
    if (response.resultType === 'error') {
      throw new Error(`federated-harness: the Codex owner refused ${method}: ${errorText(response.error)}`)
    }
    return response
  }

  /** Write one request frame and await the router's matching response. */
  private async send(method: string, params: JsonObject, timeoutMs: number): Promise<CodexIpcResponse> {
    if (this.closed) throw new Error('federated-harness: the Codex IPC client is closed')
    const requestId = randomUUID()
    const waiting = new Promise<CodexIpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error(`federated-harness: the Codex IPC router did not answer ${method}`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(requestId, { resolve, reject, timer })
    })
    this.socket.write(encodeIpcFrame({
      type: 'request',
      requestId,
      sourceClientId: this.clientId,
      version: METHOD_VERSIONS[method] ?? 0,
      method,
      params,
    }))
    return await waiting
  }

  /** Split inbound bytes into frames and settle the requests they answer. */
  private receive(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    for (;;) {
      let decoded: { readonly frame: JsonObject; readonly rest: Buffer } | undefined
      try {
        decoded = decodeIpcFrame(this.buffer)
      } catch (error: unknown) {
        this.fail(error instanceof Error ? error : new Error(String(error)))
        return
      }
      if (decoded === undefined) return
      this.buffer = decoded.rest
      const message = decoded.frame
      if (message.type !== 'response') continue
      const requestId = typeof message.requestId === 'string' ? message.requestId : undefined
      if (requestId === undefined) continue
      const entry = this.pending.get(requestId)
      if (entry === undefined) continue
      this.pending.delete(requestId)
      clearTimeout(entry.timer)
      entry.resolve({
        ...(typeof message.resultType === 'string' ? { resultType: message.resultType } : {}),
        ...(message.result === undefined ? {} : { result: message.result }),
        ...(message.error === undefined ? {} : { error: message.error }),
        ...(typeof message.handledByClientId === 'string' ? { handledByClientId: message.handledByClientId } : {}),
      })
    }
  }

  /** Reject every waiter, which is what a closed or broken connection means. */
  private fail(error: Error): void {
    this.closed = true
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }
}

/** Whether the router answered that no live owner can handle the request. */
function noClientFound(response: CodexIpcResponse): boolean {
  return response.resultType === 'error'
    && errorText(response.error).toLowerCase().includes('no-client-found')
}
