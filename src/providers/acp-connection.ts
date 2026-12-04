/** Newline-delimited JSON-RPC over a managed ACP subprocess. */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { Buffer } from 'node:buffer'
import type { Readable, Writable } from 'node:stream'

/** Read a provider-supplied JSON object without assuming its fields. */
export function acpObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** A JSON-RPC error identified by its numeric ACP code; remote messages/data stay out of diagnostics. */
export class AcpRequestError extends Error {
  constructor(readonly code: number | undefined) {
    super(`ACP request failed (${code ?? 'unknown'})`)
    this.name = 'AcpRequestError'
  }

  /** ACP v1 Authentication required. */
  get authenticationRequired(): boolean { return this.code === -32000 }
}

const MAX_FRAME_BYTES = 16 * 1024 * 1024

type MessageHandler = (method: string, params: unknown, request: boolean) => Promise<unknown>

/** One ACP connection. Closing rejects every unsettled request and detaches its readers. */
export class AcpConnection {
  private nextId = 0
  private readonly pending = new Map<number, (result: { value: unknown } | { error: Error }) => void>()
  private failure?: Error
  private tail = ''
  private incoming = Promise.resolve()

  constructor(private readonly input: Writable, private readonly output: Readable, private readonly message: MessageHandler) {
    output.setEncoding('utf8')
    output.on('data', this.read)
    output.once('end', this.ended)
    output.on('error', this.broken)
    input.on('error', this.broken)
  }

  /** Send one request. Aborting stops the local wait; the caller owns protocol cancellation. */
  request(method: string, params: unknown, signal: AbortSignal, onSubmitted?: () => void): Promise<unknown> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      if (this.failure !== undefined) throw this.failure
      const id = ++this.nextId
      const abort = () => settle({ error: signal.reason instanceof Error ? signal.reason : new Error('ACP request aborted') })
      const settle = (result: { value: unknown } | { error: Error }) => {
        this.pending.delete(id)
        signal.removeEventListener('abort', abort)
        if ('error' in result) reject(result.error)
        else resolve(result.value)
      }
      this.pending.set(id, settle)
      signal.addEventListener('abort', abort, { once: true })
      try {
        this.write({ jsonrpc: '2.0', id, method, params })
        onSubmitted?.()
      }
      catch (error) { settle({ error: error instanceof Error ? error : new Error('ACP request could not be written') }) }
    })
  }

  /** Send a notification without allocating a pending request. */
  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: '2.0', method, params })
  }

  /** Stop dispatching and fail pending requests. The process owner closes the pipes. */
  close(error = new Error('ACP connection closed')): void {
    if (this.failure !== undefined) return
    this.failure = error
    this.output.off('data', this.read)
    this.output.off('end', this.ended)
    // Keep stream error handlers until the process closes its pipes.
    for (const settle of this.pending.values()) settle({ error })
  }

  private write(message: unknown): void {
    if (this.failure !== undefined) throw this.failure
    if (this.input.destroyed || this.input.writableEnded) throw new Error('ACP input closed')
    const line = JSON.stringify(message)
    if (Buffer.byteLength(line) > MAX_FRAME_BYTES) throw new LlmError('ACP outgoing frame exceeds the size limit', 'FEDERATED_HARNESS_PROTOCOL')
    this.input.write(`${line}\n`)
  }

  private readonly ended = () => this.close(new LlmError('ACP process closed stdout', 'FEDERATED_HARNESS_PROCESS_EXIT'))
  private readonly broken = (error: Error) => this.close(error)

  private readonly read = (chunk: string) => {
    const lines = (this.tail + chunk).split('\n')
    this.tail = lines.pop() ?? ''
    for (const line of lines) {
      if (this.failure !== undefined) break
      if (Buffer.byteLength(line) > MAX_FRAME_BYTES) { this.close(new LlmError('ACP frame exceeds the size limit', 'FEDERATED_HARNESS_PROTOCOL')); break }
      if (line.trim() === '') continue
      let raw: unknown
      try { raw = JSON.parse(line) }
      catch (error) { this.close(new LlmError('ACP process wrote non-JSON output to stdout', 'FEDERATED_HARNESS_PROTOCOL', { cause: error })); break }
      const message = acpObject(raw)
      if (message?.jsonrpc !== '2.0') { this.close(new LlmError('Invalid ACP JSON-RPC message', 'FEDERATED_HARNESS_PROTOCOL')); break }
      if (typeof message.method === 'string') {
        const { method, params, id } = message
        if (id !== undefined && typeof id !== 'number' && typeof id !== 'string') {
          this.close(new LlmError('Invalid ACP request ID', 'FEDERATED_HARNESS_PROTOCOL'))
          break
        }
        // Schedule in arrival order, but do not block subsequent frames on a human approval.
        this.incoming = this.incoming.then(() => {
          if (this.failure === undefined) void this.dispatch(method, params, id)
        })
      } else if (typeof message.id === 'number') {
        const { id, result, error } = message
        this.incoming = this.incoming.then(() => {
          const settle = this.pending.get(id)
          if (error !== undefined) {
            const code = acpObject(error)?.code
            settle?.({ error: new AcpRequestError(typeof code === 'number' && Number.isInteger(code) ? code : undefined) })
          } else if ('result' in message) settle?.({ value: result })
          else settle?.({ error: new LlmError('ACP response has no result', 'FEDERATED_HARNESS_PROTOCOL') })
        })
      }
    }
    if (Buffer.byteLength(this.tail) > MAX_FRAME_BYTES) this.close(new LlmError('ACP frame exceeds the size limit', 'FEDERATED_HARNESS_PROTOCOL'))
  }

  private async dispatch(method: string, params: unknown, id: string | number | undefined): Promise<void> {
    try {
      const result = await this.message(method, params, id !== undefined)
      if (id !== undefined && this.failure === undefined) this.write({ jsonrpc: '2.0', id, result })
    } catch (error) {
      if (this.failure !== undefined) return
      if (id === undefined) this.close(error instanceof Error ? error : new Error('ACP update failed'))
      else {
        try { this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Client operation unavailable' } }) }
        catch (failure) { this.close(failure instanceof Error ? failure : new Error('ACP response could not be written')) }
      }
    }
  }
}
