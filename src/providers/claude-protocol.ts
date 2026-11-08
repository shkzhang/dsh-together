import { ToolCallId, type ContentBlock, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import type { HarnessEvent } from '../contracts.ts'

type JsonObject = Record<string, unknown>

function object(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : undefined
}

function json(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2) ?? 'null'
  } catch {
    return String(value)
  }
}

/**
 * Rendering of a call's arguments as the transcript stores them. A
 * `tool/call` row is one line of a JSONL log, and the projector writes call
 * arguments with `JSON.stringify`, so this is the same rendering — a pretty
 * one would differ from the row and make the stored log unreadable.
 * @param value - the call's arguments as the DSH tool sees them.
 * @returns the compact JSON text the session log carries.
 */
function compactJson(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? 'null'
  } catch {
    return String(value)
  }
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return json(value)
  const output: string[] = []
  for (const member of value) {
    const block = object(member)
    if (block === undefined) {
      output.push(json(member))
      continue
    }
    if (typeof block.text === 'string') output.push(block.text)
    else if (typeof block.content === 'string') output.push(block.content)
    else output.push(json(block))
  }
  return output.join('\n')
}


/**
 * Extract the subagent's own answer from one Agent tool result envelope.
 * @param output - the raw mirrored result JSON.
 * @returns the joined answer text when the envelope shape matches, otherwise
 * undefined (the caller keeps the raw output).
 */
function subagentAnswerOf(output: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return undefined
  }
  const envelope = object(parsed)
  if (envelope === undefined || typeof envelope.status !== 'string' || !Array.isArray(envelope.content)) {
    return undefined
  }
  const texts: string[] = []
  for (const block of envelope.content) {
    const entry = object(block)
    if (entry !== undefined && entry.type === 'text' && typeof entry.text === 'string' && entry.text.trim() !== '') {
      texts.push(entry.text)
    }
  }
  return texts.length > 0 ? texts.join('\n\n') : undefined
}

function usage(message: SDKResultMessage): TokenUsage | undefined {
  if (message.subtype !== 'success') return
  const value = message.usage as unknown as JsonObject
  const input = Number(value.input_tokens ?? 0)
  const cacheRead = Number(value.cache_read_input_tokens ?? 0)
  const cacheWrite = Number(value.cache_creation_input_tokens ?? 0)
  const output = Number(value.output_tokens ?? 0)
  if (![input, cacheRead, cacheWrite, output].every(Number.isFinite)) return
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + cacheRead + cacheWrite + output,
    ...(cacheRead === 0 ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === 0 ? {} : { cacheWriteTokens: cacheWrite }),
  }
}

/** Stateful normalization of official Claude Agent SDK messages. */
export class ClaudeMessageMapper {
  private cursorValue = 0
  private sessionIdValue: string | undefined
  private modelValue: string | undefined
  constructor(private readonly options: { readonly lastProductError?: () => string | undefined } = {}) {}

  /** Attempt whose retry wait is still open, so the next message starts it. */
  private pendingRetry: number | undefined
  private chainUuidValue: string | undefined
  private assistantText = ''
  private readonly startedTools = new Set<string>()

  /** Number of native messages observed in this provider invocation. */
  get cursor(): number {
    return this.cursorValue
  }

  /** Native Claude session id observed on the stream. */
  get sessionId(): string | undefined {
    return this.sessionIdValue
  }

  /** Latest native model reported by Claude Code. */
  get model(): string | undefined {
    return this.modelValue
  }

  /**
   * Last main-thread chain entry this invocation observed. A later edit
   * resumes after it, so the product drops exactly the turn it rewrote.
   */
  get chainUuid(): string | undefined {
    return this.chainUuidValue
  }

  /** Mark a tool as already projected by the permission callback. */
  markToolStarted(id: string): void {
    this.startedTools.add(id)
  }

  /** Map one SDK message to zero or more ordered DSH events. */
  /**
   * Map one SDK message. A retry is reported when the CLI schedules its wait,
   * and the next message is the attempt that followed that wait, so the
   * pending retry closes before this message's own events.
   * @param message - one message the SDK yielded.
   * @returns the DSH events this message produces, in order.
   */
  accept(message: SDKMessage): HarnessEvent[] {
    const pending = this.pendingRetry
    this.pendingRetry = undefined
    const events = this.mapMessage(message)
    return pending === undefined
      ? events
      : [{ type: 'model-retry', phase: 'started', retry: pending }, ...events]
  }

  private mapMessage(message: SDKMessage): HarnessEvent[] {
    this.cursorValue += 1
    if ('session_id' in message && typeof message.session_id === 'string') {
      this.sessionIdValue = message.session_id
    }
    // Subagent frames belong to the product's internal sidechain: their tool
    // calls and results name ids this turn never opened, so mapping them as
    // chain facts would both leak the subagent transcript into the model
    // surface and read as "the product moved on" — the evidence that made the
    // stall detector kill legitimately running subagent calls after the 120s
    // threshold. They travel as sidechain events instead, for the read-only
    // subagent projection; the Agent call itself settles when its own
    // main-chain result arrives.
    const parentToolUseId = (message as { parent_tool_use_id?: unknown }).parent_tool_use_id
    if (typeof parentToolUseId === 'string' && parentToolUseId !== '') {
      return this.sidechain(message as unknown as JsonObject, parentToolUseId)
    }
    if ((message.type === 'assistant' || message.type === 'user')
      && typeof message.uuid === 'string' && message.uuid.length > 0) {
      // Partial stream events are not chain entries, so only settled
      // main-thread messages move the point.
      this.chainUuidValue = message.uuid
    }
    if (message.type === 'system' && message.subtype === 'init') {
      this.modelValue = productModel(message.model) ?? this.modelValue
      return [{ type: 'status', status: 'initialized', detail: `Claude Code ${message.claude_code_version}` }]
    }
    if (message.type === 'system' && message.subtype === 'api_retry') {
      // The CLI retries a transient upstream failure several times before the
      // turn can fail, and every attempt it schedules is worth a row of its own.
      this.pendingRetry = message.attempt
      return [{
        type: 'model-retry',
        phase: 'scheduled',
        retry: message.attempt,
        maxRetries: message.max_retries,
        delayMs: message.retry_delay_ms,
        failure: {
          // The product's own attempt numbering rides the reason, while DSH
          // numbers the chain it renders.
          message: `API error (${message.error_status === null ? 'no response' : String(message.error_status)})`
            + ` · attempt ${String(message.attempt)}/${String(message.max_retries)}`
            + productDetail(this.options.lastProductError),
          code: typeof message.error === 'string' ? message.error : 'api_error',
          ...(message.error_status === null ? {} : { status: message.error_status }),
        },
      }]
    }
    if (message.type === 'assistant') return this.assistant(message as unknown as JsonObject)
    if (message.type === 'user') return this.user(message as unknown as JsonObject)
    if (message.type === 'result') return this.result(message)
    if (message.type === 'stream_event') return this.streamEvent(message as unknown as JsonObject)
    if (message.type === 'system' && message.subtype === 'status') {
      return [{ type: 'status', status: message.status ?? 'idle' }]
    }
    if (message.type === 'system' && message.subtype === 'permission_denied') {
      return [{
        type: 'tool-completed',
        id: message.tool_use_id,
        output: `Claude Code denied ${message.tool_name}.`,
        isError: true,
      }]
    }
    return []
  }

  /**
   * Map one partial streaming event to a transient text delta. The settled
   * `assistant` message later replaces the accumulated live chunks. Thinking
   * deltas stream on the reasoning channel, matching the reasoning block the
   * settled message carries for the same content.
   */
  private streamEvent(message: JsonObject): HarnessEvent[] {
    const event = object(message.event)
    if (event === undefined || event.type !== 'content_block_delta') return []
    const delta = object(event.delta)
    if (delta === undefined) return []
    const index = typeof event.index === 'number' ? event.index : 0
    if (delta.type === 'text_delta' && typeof delta.text === 'string') {
      return [{ type: 'assistant-delta', id: `claude-block-${String(index)}`, text: delta.text }]
    }
    if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
      return [{
        type: 'assistant-delta',
        id: `claude-block-${String(index)}`,
        text: delta.thinking,
        channel: 'reasoning',
      }]
    }
    return []
  }

  private assistant(message: JsonObject): HarnessEvent[] {
    const apiMessage = object(message.message)
    if (apiMessage === undefined || !Array.isArray(apiMessage.content)) return []
    if (typeof apiMessage.model === 'string') {
      this.modelValue = productModel(apiMessage.model) ?? this.modelValue
    }
    const blocks: ContentBlock[] = []
    const toolStarts: HarnessEvent[] = []
    for (const raw of apiMessage.content) {
      const block = object(raw)
      if (block === undefined) continue
      if (block.type === 'text' && typeof block.text === 'string') {
        blocks.push({ type: 'text', text: block.text })
        this.assistantText += block.text
        continue
      }
      if (block.type === 'thinking' && typeof block.thinking === 'string') {
        blocks.push({ type: 'reasoning', text: block.thinking })
        continue
      }
      if (block.type === 'tool_use'
        && typeof block.id === 'string'
        && typeof block.name === 'string') {
        const callId = ToolCallId(`claude:${block.id}`)
        // One mapping produces both halves of this call. The session format
        // pairs a `tool/call` row with the advertisement it continues and
        // rejects the log when the two spellings differ, so the message block
        // and the tool event cannot each render the call their own way: the
        // DSH-shaped name and arguments below are the ones the card and the row
        // are built from.
        const display = dshToolCall(block.name, block.input ?? {})
        blocks.push({
          type: 'tool-call',
          id: callId,
          name: display.name,
          arguments: compactJson(display.arguments),
        })
        if (!this.startedTools.has(block.id)) {
          this.startedTools.add(block.id)
          toolStarts.push({
            type: 'tool-started',
            id: block.id,
            name: display.name,
            arguments: display.arguments,
          })
        }
      }
    }
    const events: HarnessEvent[] = []
    if (blocks.length > 0) {
      events.push({
        type: 'assistant',
        id: typeof message.uuid === 'string' ? message.uuid : `claude-message-${this.cursorValue}`,
        phase: 'unknown',
        content: blocks,
        ...(this.modelValue === undefined ? {} : { model: this.modelValue }),
      })
    }
    return [...events, ...toolStarts]
  }

  private user(message: JsonObject): HarnessEvent[] {
    const apiMessage = object(message.message)
    if (apiMessage === undefined) return []
    const content = typeof apiMessage.content === 'string' ? [] : apiMessage.content
    if (!Array.isArray(content)) return []
    const events: HarnessEvent[] = []
    for (const raw of content) {
      const block = object(raw)
      if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
      // The CLI mirrors the tool's structured result verbatim; for the Agent
      // tool that envelope wraps the subagent's own answer in bookkeeping
      // (status, prompt echo, agent id, usage, tool statistics). The answer is
      // what this row means, so that one envelope shape is unwrapped and every
      // other tool keeps the raw mirror.
      const output = message.tool_use_result === undefined
        ? contentText(block.content)
        : json(message.tool_use_result)
      events.push({
        type: 'tool-completed',
        id: block.tool_use_id,
        output: subagentAnswerOf(output) ?? output,
        isError: block.is_error === true,
      })
    }
    return events
  }

  /**
   * Normalize one subagent sidechain frame. Assistant frames keep their prose,
   * reasoning, and the subagent's own tool calls; user frames keep the results
   * that settle those calls. Everything else (stream fragments, system notes)
   * carries nothing for the projection.
   * @param message - the sidechain frame exactly as the SDK yielded it.
   * @param parent - native id of the Agent call whose subagent is reporting.
   * @returns the single sidechain event, or none for a frame with no content.
   */
  private sidechain(message: JsonObject, parent: string): HarnessEvent[] {
    const apiMessage = object(message.message)
    if (apiMessage === undefined) return []
    const content = apiMessage.content
    if (message.type === 'assistant' && Array.isArray(content)) {
      const blocks: ContentBlock[] = []
      for (const raw of content) {
        const block = object(raw)
        if (block === undefined) continue
        if (block.type === 'text' && typeof block.text === 'string') {
          blocks.push({ type: 'text', text: block.text })
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          blocks.push({ type: 'reasoning', text: block.thinking })
        } else if (block.type === 'tool_use'
          && typeof block.id === 'string'
          && typeof block.name === 'string') {
          blocks.push({
            type: 'tool-call',
            id: ToolCallId(block.id),
            name: block.name,
            arguments: json(block.input ?? {}),
          })
        }
      }
      if (blocks.length === 0) return []
      return [{
        type: 'sidechain',
        parent,
        frame: {
          kind: 'assistant',
          blocks,
          ...(typeof apiMessage.model === 'string' && apiMessage.model !== '' ? { model: apiMessage.model } : {}),
        },
      }]
    }
    if (message.type === 'user' && Array.isArray(content)) {
      for (const raw of content) {
        const block = object(raw)
        if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
        return [{
          type: 'sidechain',
          parent,
          frame: {
            kind: 'tool-result',
            id: block.tool_use_id,
            output: message.tool_use_result === undefined
              ? contentText(block.content)
              : json(message.tool_use_result),
            isError: block.is_error === true,
          },
        }]
      }
    }
    return []
  }

  private result(message: SDKResultMessage): HarnessEvent[] {
    if (message.subtype !== 'success' || message.is_error) return []
    const answer = message.result.trim()
    if (answer === '' || this.assistantText.trim().endsWith(answer)) return []
    this.assistantText += message.result
    const tokenUsage = usage(message)
    return [{
      type: 'assistant',
      id: String(message.uuid),
      phase: 'final',
      content: [{ type: 'text', text: message.result }],
      ...(this.modelValue === undefined ? {} : { model: this.modelValue }),
      ...(tokenUsage === undefined ? {} : { usage: tokenUsage }),
    }]
  }
}

/** Upstream rejections the CLI prints as assistant text before it gives up. */
const CLAUDE_GATEWAY_FAILURE = /^API Error:\s*5\d\d\b|no available .*accounts supporting model/iu

/**
 * Read an upstream gateway rejection out of one CLI message. The CLI surfaces
 * the rejection as assistant text and then retries for minutes before its
 * process exits, so the provider ends the turn on that text instead of leaving
 * the person with no output for the whole retry window.
 * @param message - one message the SDK yielded.
 * @returns the gateway's own words when this message reports a failure.
 */
export function claudeApiFailure(message: SDKMessage): string | undefined {
  if (message.type !== 'assistant') return undefined
  const text = message.message.content
    .flatMap(block => block.type === 'text' ? [block.text] : [])
    .join('\n')
    .trim()
  return CLAUDE_GATEWAY_FAILURE.test(text) ? text : undefined
}

/**
 * Model id the CLI reports for messages it synthesizes itself — an error
 * notice, a slash-command answer, a locally produced result. Recording it as
 * the answering model would label the reply with no model at all, so the
 * mapper keeps the last real id instead and the projector falls back to the
 * model the turn was asked for.
 */
const SYNTHETIC_MODEL = '<synthetic>'

/**
 * @param read - accessor for the last upstream failure line the CLI printed.
 * @returns the detail to append to a retry's reason, empty when none is known.
 */
function productDetail(read: (() => string | undefined) | undefined): string {
  const detail = read?.()
  return detail === undefined || detail === '' ? '' : ` · ${detail}`
}

/**
 * @param value - model id one SDK message reports.
 * @returns the id, or undefined when the message carries no real model.
 */
function productModel(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.toLowerCase() === SYNTHETIC_MODEL) return undefined
  return trimmed
}

/** Validate the terminal SDK result without exposing its internal object graph. */
export function assertClaudeResult(message: SDKResultMessage): 'completed' | 'interrupted' {
  if (message.subtype === 'success' && !message.is_error && message.result.trim() !== '') {
    return 'completed'
  }
  const subtype = message.subtype
  const details = 'errors' in message && Array.isArray(message.errors) ? message.errors.join('; ') : ''
  throw new Error(`federated-harness: Claude Code turn failed (${subtype})${details === '' ? '' : `: ${details}`}`)
}
/**
 * Map one Claude Code tool call onto DSH's own tool vocabulary where the
 * shapes line up, so the native card renders it instead of a generic blob.
 * Claude's `Bash` matches DSH's `bash`: command plus a non-empty description.
 */
function dshToolCall(name: string, input: unknown): { name: string; arguments: unknown } {
  const args = typeof input === 'object' && input !== null && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {}
  const string = (key: string): string | undefined =>
    typeof args[key] === 'string' ? args[key] as string : undefined
  const number = (key: string): number | undefined =>
    typeof args[key] === 'number' && Number.isFinite(args[key] as number) ? args[key] as number : undefined
  const defined = (entries: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined))

  switch (name) {
    case 'Bash': {
      const command = string('command') ?? ''
      const described = string('description')
      const description = described !== undefined && described.trim() !== ''
        ? described
        : `Claude Code: ${command.slice(0, 80)}`
      return {
        name: 'bash',
        arguments: defined({ command, description, timeoutMs: number('timeout') }),
      }
    }
    case 'Read':
      return {
        name: 'read',
        arguments: defined({ file_path: string('file_path'), offset: number('offset'), limit: number('limit') }),
      }
    case 'Edit':
      return {
        name: 'edit',
        arguments: defined({
          file_path: string('file_path'),
          old_string: string('old_string'),
          new_string: string('new_string'),
          replace_all: typeof args.replace_all === 'boolean' ? args.replace_all : undefined,
        }),
      }
    case 'Write':
      return { name: 'write', arguments: defined({ file_path: string('file_path'), content: string('content') }) }
    case 'Grep':
      return {
        name: 'grep',
        arguments: defined({ pattern: string('pattern'), path: string('path'), include: string('include') }),
      }
    case 'Glob':
      return { name: 'glob', arguments: defined({ pattern: string('pattern'), path: string('path') }) }
    case 'WebSearch': {
      const query = string('query')
      return { name: 'web_search', arguments: { queries: query === undefined ? [] : [query] } }
    }
    case 'WebFetch':
      return { name: 'web_fetch', arguments: defined({ url: string('url') }) }
    // `Agent`/`Task`, `TodoWrite`, and `AskUserQuestion` keep their product
    // arguments but take DSH's own names, so the chat groups bucket them as
    // subagent/plan/question activity instead of the generic tools bucket.
    case 'Agent':
    case 'Task':
      return { name: 'subagent', arguments: input ?? {} }
    case 'TodoWrite':
      return { name: 'todo_write', arguments: input ?? {} }
    case 'AskUserQuestion':
      return { name: 'ask_user_question', arguments: input ?? {} }
    default:
      return { name, arguments: input ?? {} }
  }
}
