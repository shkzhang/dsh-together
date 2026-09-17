/**
 * Client for the ZCode Protocol stdio app server: the same `app-server
 * --stdio` process the ZCode desktop app drives. The wire is line-framed JSON
 * without a JSON-RPC envelope — requests are `{id, method, params}`, responses
 * `{id, result}` or `{id, error}`, notifications `{method, params}`, and the
 * server itself asks the client back with `{id, method, params}` requests that
 * must be answered by echoing its string id. Probing the installed app server
 * validated every shape this client relies on.
 * @module dsh-federated-harness/providers/zcode-appserver
 */

import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'

/** Error the app server reports for one client request. */
export interface ZcodeAppServerError {
  readonly code: number
  readonly message: string
}

/** One permission the app server asks the client to decide. */
export interface ZcodePermissionRequest {
  readonly requestId: string
  readonly sessionId: string
  readonly turnId?: string
  readonly toolCallId?: string
  readonly toolName: string
  readonly input: unknown
  readonly reason?: string
  readonly riskLevel?: string
  /** Answer options the product offers, each carrying its native decision. */
  readonly options: readonly ZcodePermissionOption[]
}

/** One answer option a permission request offers. */
export interface ZcodePermissionOption {
  readonly kind: string
  readonly optionId: string
  readonly name?: string
}

/** Decision handed back for one {@link ZcodePermissionRequest}. */
export interface ZcodePermissionDecision {
  readonly decision: 'allow' | 'deny' | 'escalate' | 'modify'
  readonly reason?: string
}

/** One structured question the app server asks the client to answer. */
export interface ZcodeUserInputRequest {
  readonly requestId: string
  readonly sessionId: string
  readonly question: string
  readonly header?: string
  readonly options?: readonly string[]
}

/** Live facts the app server reports while its sessions run. */
export interface ZcodeAppServerEvents {
  /** One streamed assistant text delta (`model.streaming`, `text_delta`). */
  onDelta(sessionId: string, text: string, assistantMessageId: string | undefined): void
  /** The product asked for a permission decision. */
  onPermission(request: ZcodePermissionRequest): Promise<ZcodePermissionDecision>
  /** The product asked the user a structured question. */
  onUserInput(request: ZcodeUserInputRequest): Promise<{ readonly answer: string } | undefined>
  /** One turn settled; the payload is the `turn.completed` event. */
  onTurnCompleted(sessionId: string, payload: Record<string, unknown>): void
}

/** Preferences the client hands the app server when it materializes a session. */
const RUNTIME_PREFERENCES = {
  nativeSearchEnhancementsEnabled: false,
  memoryEnabled: false,
  askUserQuestionAutoResolutionEnabled: false,
}

function parseLine(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}


/**
 * Map one `session/event` notification payload to its live callbacks. The
 * event types this reducer knows are the ones probing observed; anything else
 * is skipped, so a newer app that adds one costs nothing.
 * @param events - live callbacks of the running turn.
 * @param notification - `session/event` params.
 */
export function applySessionEvent(
  events: ZcodeAppServerEvents,
  notification: unknown,
): void {
  const entry = parseLine(typeof notification === 'string' ? notification : JSON.stringify(notification ?? {}))
  const payload = entry === undefined ? undefined : parseLine(JSON.stringify(entry.payload ?? {}))
  if (entry === undefined || payload === undefined) return
  const sessionId = text(entry.sessionId) ?? 'unknown'
  switch (entry.type) {
    case 'model.streaming': {
      if (payload.kind !== 'text_delta') return
      const delta = text(payload.delta)
      if (delta !== undefined) {
        events.onDelta(sessionId, delta, text(payload.assistantMessageId))
      }
      return
    }
    case 'turn.completed': {
      events.onTurnCompleted(sessionId, payload)
      return
    }
    default:
      return
  }
}

/**
 * App-server client over one managed subprocess. One client serves many
 * sessions; each DSH turn addresses its own `sessionId` through it.
 */
export class ZcodeAppServerClient {
  private nextId = 1
  private readonly pending = new Map<number, {
    resolve: (value: Record<string, unknown>) => void
    reject: (error: ZcodeAppServerError) => void
  }>()
  private buffer = ''
  private closed = false
  private readonly dead: Promise<never>

  constructor(
    private readonly handle: SubprocessHandle,
    private readonly events: ZcodeAppServerEvents,
  ) {
    this.dead = new Promise((_resolve, reject) => {
      handle.done.then(
        outcome => reject(new Error(
          `federated-harness: ZCode app server exited with code ${String(outcome.exitCode)}`,
        )),
        (error: unknown) => reject(error instanceof Error ? error : new Error(String(error))),
      )
    })
    handle.stdout?.on('data', (chunk: unknown) => this.receive(Buffer.from(chunk as Uint8Array).toString('utf8')))
  }

  /**
   * Send one request and await its result.
   * @param method - protocol method name.
   * @param params - request parameters.
   * @returns the server's result object.
   * @throws the server's error, or the stream failure that ended the client.
   */
  async request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error('federated-harness: ZCode app server client is closed')
    const id = this.nextId
    this.nextId += 1
    // The response can arrive in the same tick the write lands on a loopback
    // stream, so the pending entry exists before the frame goes out.
    const settled = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      void this.dead.catch((error: Error) => {
        if (this.pending.delete(id)) reject(error)
      })
    })
    const payload = JSON.stringify({ id, method, params })
    const write = new Promise<void>((resolve, reject) => {
      this.handle.stdin?.write(`${payload}\n`, error => error === undefined || error === null ? resolve() : reject(error))
    })
    await Promise.race([write, this.dead])
    return await settled
  }

  /** Stop reading; later requests fail. The process owner terminates the child. */
  close(): void {
    this.closed = true
    for (const [, pending] of this.pending) {
      pending.reject({ code: -32000, message: 'federated-harness: ZCode app server client closed' })
    }
    this.pending.clear()
  }

  private receive(chunk: string): void {
    this.buffer += chunk
    for (;;) {
      const newline = this.buffer.indexOf('\n')
      if (newline < 0) return
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line === '') continue
      const message = parseLine(line)
      if (message === undefined) continue
      if (typeof message.method === 'string') {
        if (message.id === undefined) {
          this.dispatchNotification(message.method, message.params)
        } else {
          void this.answerServerRequest(message.id, message.method, message.params)
        }
        continue
      }
      if (typeof message.id === 'number') {
        const pending = this.pending.get(message.id)
        if (pending === undefined) continue
        this.pending.delete(message.id)
        const error = message.error as ZcodeAppServerError | undefined
        if (error !== undefined && typeof error.code === 'number') pending.reject(error)
        else pending.resolve((message.result ?? {}) as Record<string, unknown>)
      }
    }
  }

  private dispatchNotification(method: string, params: unknown): void {
    if (method === 'session/event') {
      applySessionEvent(this.events, params)
      return
    }
    // startup/storageState, process/mcpTelemetry, state.updated, and
    // computer-use operation events carry no turn fact this client needs.
  }

  private async answerServerRequest(
    id: unknown,
    method: string,
    params: unknown,
  ): Promise<void> {
    const entry = parseLine(JSON.stringify(params ?? {}))
    const reply = (body: Record<string, unknown>): void => {
      this.handle.stdin?.write(`${JSON.stringify({ id, ...body })}\n`)
    }
    try {
      if (method === 'session/requestRuntimePreferences') {
        reply({ result: { ...RUNTIME_PREFERENCES } })
        return
      }
      if (method === 'interaction/requestPermission') {
        if (entry === undefined) {
          reply({ error: { code: -32602, message: 'unparsable permission request' } })
          return
        }
        const options: ZcodePermissionOption[] = []
        if (Array.isArray(entry.options)) {
          for (const member of entry.options) {
            const parsed = parseLine(JSON.stringify(member ?? {}))
            if (parsed === undefined) continue
            const optionId = text(parsed.optionId)
            const kind = text(parsed.kind)
            const name = text(parsed.name)
            if (optionId === undefined || kind === undefined) continue
            options.push({ kind, optionId, ...(name === undefined ? {} : { name }) })
          }
        }
        const turnId = text(entry.turnId)
        const toolCallId = text(entry.toolCallId)
        const reason = text(entry.reason)
        const riskLevel = text(entry.riskLevel)
        const request: ZcodePermissionRequest = {
          requestId: text(entry.requestId) ?? 'unknown',
          sessionId: text(entry.sessionId) ?? 'unknown',
          ...(turnId === undefined ? {} : { turnId }),
          ...(toolCallId === undefined ? {} : { toolCallId }),
          toolName: text(entry.toolName) ?? 'unknown',
          input: entry.input,
          ...(reason === undefined ? {} : { reason }),
          ...(riskLevel === undefined ? {} : { riskLevel }),
          options: [...options],
        }
        const decision = await this.events.onPermission(request)
        reply({ result: { decision: decision.decision, ...(decision.reason === undefined ? {} : { reason: decision.reason }) } })
        return
      }
      if (method === 'interaction/requestUserInput') {
        if (entry === undefined) {
          reply({ error: { code: -32602, message: 'unparsable user input request' } })
          return
        }
        const question = text(entry.question) ?? text(entry.message) ?? text(entry.prompt) ?? 'ZCode asks for input'
        const rawOptions = Array.isArray(entry.options)
          ? entry.options.filter((option): option is string => typeof option === 'string')
          : []
        const header = text(entry.header)
        const answer = await this.events.onUserInput({
          requestId: text(entry.requestId) ?? 'unknown',
          sessionId: text(entry.sessionId) ?? 'unknown',
          question,
          ...(header === undefined ? {} : { header }),
          ...(rawOptions.length === 0 ? {} : { options: [...rawOptions] }),
        })
        if (answer === undefined) reply({ error: { code: -32001, message: 'no answer available' } })
        else reply({ result: { ...answer } })
        return
      }
      // Auth-header and browser-list requests have nothing to answer from DSH;
      // refusing them keeps the product waiting on nothing.
      reply({ error: { code: -32001, message: `federated-harness does not answer ${method}` } })
    } catch (error: unknown) {
      reply({ error: { code: -32000, message: error instanceof Error ? error.message : String(error) } })
    }
  }
}

/** Shape of one `turn.completed` event payload the client waited for. */
export interface ZcodeTurnCompletion {
  readonly response: string
  readonly resultType: string
  readonly tokenCount?: number
  readonly toolCallCount?: number
}

/**
 * Read the settled facts off a `turn.completed` payload.
 * @param payload - `turn.completed` event payload.
 * @returns the completion, or undefined when the payload holds no response.
 */
export function zcodeTurnCompletion(payload: Record<string, unknown>): ZcodeTurnCompletion | undefined {
  const response = typeof payload.response === 'string' ? payload.response : undefined
  const resultType = text(payload.resultType) ?? text(payload.status) ?? 'unknown'
  if (response === undefined) return undefined
  return {
    response,
    resultType,
    ...(typeof payload.tokenCount === 'number' ? { tokenCount: payload.tokenCount } : {}),
    ...(typeof payload.toolCallCount === 'number' ? { toolCallCount: payload.toolCallCount } : {}),
  }
}
