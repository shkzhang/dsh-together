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

/** One answer option of a v4 question, carrying the native value it selects. */
export interface ZcodeUserQuestionOption {
  readonly label: string
  readonly value?: string
  readonly description?: string
}

/** One v4 question of an `interaction/requestUserInput` ask. */
export interface ZcodeUserQuestion {
  readonly question: string
  readonly header?: string
  readonly options: readonly ZcodeUserQuestionOption[]
  readonly multiSelect?: boolean
}

/**
 * Answer handed back for one {@link ZcodeUserInputRequest}, in the product's
 * strict reply schema: `{action, content?, reason?}` with no other key. The
 * product rejects any other shape (and a skipped ask must answer `decline`,
 * not an error) or the whole ask surfaces as "Permission request failed".
 */
export interface ZcodeUserInputAnswer {
  readonly action: 'accept' | 'decline' | 'cancel'
  readonly content?: Record<string, unknown>
}

/** One structured question the app server asks the client to answer. */
export interface ZcodeUserInputRequest {
  readonly requestId: string
  readonly sessionId: string
  readonly question: string
  readonly header?: string
  readonly options?: readonly string[]
  /** v4 structured questions; the flat fields above are the legacy shape. */
  readonly questions?: readonly ZcodeUserQuestion[]
  /** Interaction marker the product attached (`plan_approval` for an ExitPlanMode ask). */
  readonly interaction?: string
}

/** One native call the app server reported as scheduled, with its complete input. */
export interface ZcodeToolCallEvent {
  readonly sessionId: string
  readonly toolCallId: string
  readonly toolName: string
  /** Complete parsed input when the model stream carried it; the scheduled row alone names no input. */
  readonly input: unknown
}

/** One native call the app server settled, with its display output. */
export interface ZcodeToolResultEvent {
  readonly sessionId: string
  readonly toolCallId: string
  /** Output text the product itself would display for the call. */
  readonly output: string
  readonly isError: boolean
  /** Wall-clock duration the product measured for the call, when it reports one. */
  readonly durationMs?: number
  /** Process exit status of a command call, when the product reports one. */
  readonly exitCode?: number
}

/** Live facts the app server reports while its sessions run. */
export interface ZcodeAppServerEvents {
  /** One streamed assistant text delta (`model.streaming`, `text_delta`). */
  onDelta(sessionId: string, text: string, assistantMessageId: string | undefined): void
  /** One streamed reasoning delta (`model.streaming`, `reasoning_delta`). */
  onReasoningDelta(sessionId: string, text: string, assistantMessageId: string | undefined): void
  /** The model began writing one native call's arguments (`tool_input_start`). */
  onToolInputStart(sessionId: string, toolCallId: string, toolName: string): void
  /** One streamed fragment of a native call's arguments (`tool_input_delta`). */
  onToolInputDelta(sessionId: string, toolCallId: string, delta: string): void
  /**
   * The model scheduled one native call (`model.streaming` `tool_call`, or the
   * `tool.updated` scheduled row when the stream carried no input).
   */
  onToolCall(event: ZcodeToolCallEvent): void
  /** One native call settled (`tool.updated` `result` or `error`). */
  onToolResult(event: ZcodeToolResultEvent): void
  /** The product asked for a permission decision. */
  onPermission(request: ZcodePermissionRequest): Promise<ZcodePermissionDecision>
  /** The product asked the user a structured question. */
  onUserInput(request: ZcodeUserInputRequest): Promise<ZcodeUserInputAnswer | undefined>
  /** One turn settled; the payload is the `turn.completed` event. */
  onTurnCompleted(sessionId: string, payload: Record<string, unknown>): void
  /** One turn failed; the payload is the `turn.failed` event. */
  onTurnFailed(sessionId: string, payload: Record<string, unknown>): void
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

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Parse the `questions[]` of an `interaction/requestUserInput` ask. Unknown
 * members are dropped, so a newer option field costs nothing; an unparsable
 * entry yields no questions and the caller falls back to the legacy fields.
 * @param value - raw `questions` member of the request params.
 * @returns the structured questions, possibly none.
 */
function zcodeUserQuestions(value: unknown): readonly ZcodeUserQuestion[] {
  if (!Array.isArray(value)) return []
  const questions: ZcodeUserQuestion[] = []
  for (const member of value) {
    const entry = record(member)
    const question = text(entry?.question)
    if (entry === undefined || question === undefined) continue
    const options: ZcodeUserQuestionOption[] = []
    for (const rawOption of Array.isArray(entry.options) ? entry.options : []) {
      const option = record(rawOption)
      const label = text(option?.label)
      const optionValue = text(option?.value)
      const description = text(option?.description)
      if (label === undefined) continue
      options.push({
        label,
        ...(optionValue === undefined ? {} : { value: optionValue }),
        ...(description === undefined ? {} : { description }),
      })
    }
    const header = text(entry.header)
    questions.push({
      question,
      ...(header === undefined ? {} : { header }),
      options,
      ...(entry.multiSelect === true ? { multiSelect: true } : {}),
    })
  }
  return questions
}

/**
 * Read the bounded stderr a collected-stdio child kept, whole, from offset 0.
 * Called once at child exit, so one read covers everything the process printed.
 * @param handle - the exited child's handle.
 * @returns the retained stderr tail, or '' when the stream never existed.
 */
export function readCollectedStderr(handle: SubprocessHandle): string {
  const reader = handle.collected?.stderr
  if (reader === undefined) return ''
  try {
    return reader.readFrom(0).text.slice(-2_000)
  } catch {
    return ''
  }
}

/**
 * Describe one app-server exit for the error a waiting turn reports: the exit
 * facts first, then the product's own stderr lines — the account of why the
 * process died that a bare "closed" would swallow.
 * @param outcome - the child's exit code and signal.
 * @param stderr - the child's collected stderr tail.
 * @returns the failure message.
 */
export function describeServerExit(outcome: { readonly exitCode?: number | null; readonly signal?: string | null }, stderr: string): string {
  const exit = outcome.signal !== undefined && outcome.signal !== null
    ? `killed by ${outcome.signal}`
    : `exited with code ${String(outcome.exitCode ?? 'unknown')}`
  const detail = stderr.trim()
  return detail === ''
    ? `federated-harness: ZCode app server ${exit}`
    : `federated-harness: ZCode app server ${exit}; stderr: ${detail}`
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
  if (entry === undefined) return
  const payload = record(entry.payload)
  if (payload === undefined) return
  const sessionId = text(entry.sessionId) ?? 'unknown'
  switch (entry.type) {
    case 'model.streaming': {
      const kind = payload.kind
      if (kind === 'text_delta' || kind === 'reasoning_delta') {
        const delta = text(payload.delta)
        const messageId = text(payload.assistantMessageId)
        if (delta !== undefined) {
          if (kind === 'text_delta') events.onDelta(sessionId, delta, messageId)
          else events.onReasoningDelta(sessionId, delta, messageId)
        }
        return
      }
      if (kind === 'tool_input_start' || kind === 'tool_input_delta') {
        const toolCallId = text(payload.toolCallId)
        if (toolCallId === undefined) return
        if (kind === 'tool_input_start') {
          const toolName = text(payload.toolName)
          if (toolName !== undefined) events.onToolInputStart(sessionId, toolCallId, toolName)
          return
        }
        const delta = text(payload.delta)
        if (delta !== undefined && delta !== '') events.onToolInputDelta(sessionId, toolCallId, delta)
        return
      }
      if (kind === 'tool_call') {
        const toolCallId = text(payload.toolCallId)
        const toolName = text(payload.toolName)
        if (toolCallId !== undefined && toolName !== undefined) {
          events.onToolCall({ sessionId, toolCallId, toolName, input: payload.input })
        }
      }
      return
    }
    case 'tool.updated': {
      const kind = payload.kind
      const toolCallId = text(payload.toolCallId)
      if (toolCallId === undefined) return
      if (kind === 'scheduled') {
        const toolName = text(payload.toolName)
        if (toolName !== undefined) {
          events.onToolCall({
            sessionId,
            toolCallId,
            toolName,
            input: payload.input ?? {},
          })
        }
        return
      }
      if (kind === 'result' || kind === 'error') {
        const result = record(payload.result)
        const error = record(payload.error)
        const perf = record(result?.perf)
        const command = record(record(perf?.detail)?.command)
        events.onToolResult({
          sessionId,
          toolCallId,
          output: kind === 'error'
            ? text(error?.message) ?? text(error?.type) ?? 'tool failed'
            : text(result?.content) ?? '',
          isError: kind === 'error' || result?.success === false,
          ...(typeof perf?.totalMs === 'number' ? { durationMs: perf.totalMs } : {}),
          ...(typeof command?.exitCode === 'number' ? { exitCode: command.exitCode } : {}),
        })
      }
      return
    }
    case 'turn.completed': {
      events.onTurnCompleted(sessionId, payload)
      return
    }
    case 'turn.failed': {
      events.onTurnFailed(sessionId, payload)
      return
    }
    default:
      return
  }
}

/** App-server client over one managed subprocess. One client serves many
 * sessions; each DSH turn addresses its own `sessionId` through it.
 */
export class ZcodeAppServerClient {
  private nextId = 1
  private readonly pending = new Map<number, {
    resolve: (value: Record<string, unknown>) => void
    reject: (error: ZcodeAppServerError) => void
  }>()
  /**
   * Permission decisions still being answered, keyed by the call they govern.
   * The app server re-sends an ask after roughly one second of silence, so a
   * slow decision would otherwise answer twice — and the duplicate answer walks
   * the approval chain a second time.
   */
  private readonly answeringPermissions = new Map<string, Promise<ZcodePermissionDecision>>()
  private buffer = ''
  private closed = false
  private readonly dead: Promise<never>
  private readonly deadReject: (error: Error) => void

  constructor(
    private readonly handle: SubprocessHandle,
    private readonly events: ZcodeAppServerEvents,
  ) {
    const dead = Promise.withResolvers<never>()
    this.dead = dead.promise
    this.deadReject = dead.reject
    // Keep the rejection observed even when no request or leg races it, so a
    // client that dies idle never surfaces as an unhandled rejection.
    void dead.promise.catch(() => {})
    handle.done.then(
      outcome => this.deadReject(new Error(describeServerExit(outcome, readCollectedStderr(handle)))),
      (error: unknown) => this.deadReject(error instanceof Error ? error : new Error(String(error))),
    )
    handle.stdout?.on('data', (chunk: unknown) => this.receive(Buffer.from(chunk as Uint8Array).toString('utf8')))
  }

  /**
   * The promise that rejects when this client stops being usable — the child
   * exited, or the owner closed the client. In-flight turns race this: a
   * process death delivers no turn event, and nothing else would settle them.
   * @returns a promise that never resolves.
   */
  whenDead(): Promise<never> {
    return this.dead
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

  /**
   * Stop reading; later requests fail. The process owner terminates the child.
   * @param reason - why the client is closing, when the closing side knows it
   * (a child exit, say); in-flight requests reject with it instead of a bare
   * "closed" that hides the failure the turn actually hit.
   */
  close(reason?: Error): void {
    this.closed = true
    const message = reason?.message ?? 'federated-harness: ZCode app server client closed'
    for (const [, pending] of this.pending) {
      pending.reject(Object.assign(new Error(message), { code: -32000 }))
    }
    this.pending.clear()
    this.deadReject(new Error(message))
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

  /** Answer one ask, folding a re-ask for the same call into the decision already on its way. */
  private permissionDecision(request: ZcodePermissionRequest): Promise<ZcodePermissionDecision> {
    const key = request.toolCallId ?? request.requestId
    const inFlight = this.answeringPermissions.get(key)
    if (inFlight !== undefined) return inFlight
    const decision = this.events.onPermission(request).finally(() => {
      this.answeringPermissions.delete(key)
    })
    this.answeringPermissions.set(key, decision)
    return decision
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
        const decision = await this.permissionDecision(request)
        reply({ result: { decision: decision.decision, ...(decision.reason === undefined ? {} : { reason: decision.reason }) } })
        return
      }
      if (method === 'interaction/requestUserInput') {
        if (entry === undefined) {
          reply({ error: { code: -32602, message: 'unparsable user input request' } })
          return
        }
        // v4 asks carry their options inside `questions[]` (plan approval and
        // AskUserQuestion both do); the flat top-level fields are the legacy
        // shape. Reading only the flat fields loses every option button.
        const questions = zcodeUserQuestions(entry.questions)
        const first = questions[0]
        const question = first?.question
          ?? text(entry.question) ?? text(entry.message) ?? text(entry.prompt)
          ?? 'ZCode asks for input'
        const rawOptions = first !== undefined
          ? first.options.map(option => option.label)
          : Array.isArray(entry.options)
            ? entry.options.filter((option): option is string => typeof option === 'string')
            : []
        const header = first?.header ?? text(entry.header)
        const interaction = text(record(entry.schema)?.interaction)
        const answer = await this.events.onUserInput({
          requestId: text(entry.requestId) ?? 'unknown',
          sessionId: text(entry.sessionId) ?? 'unknown',
          question,
          ...(header === undefined ? {} : { header }),
          ...(rawOptions.length === 0 ? {} : { options: [...rawOptions] }),
          ...(questions.length === 0 ? {} : { questions }),
          ...(interaction === undefined ? {} : { interaction }),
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
