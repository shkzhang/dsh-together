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

  /** Mark a tool as already projected by the permission callback. */
  markToolStarted(id: string): void {
    this.startedTools.add(id)
  }

  /** Map one SDK message to zero or more ordered DSH events. */
  accept(message: SDKMessage): HarnessEvent[] {
    this.cursorValue += 1
    if ('session_id' in message && typeof message.session_id === 'string') {
      this.sessionIdValue = message.session_id
    }
    if (message.type === 'system' && message.subtype === 'init') {
      this.modelValue = message.model
      return [{ type: 'status', status: 'initialized', detail: `Claude Code ${message.claude_code_version}` }]
    }
    if (message.type === 'assistant') return this.assistant(message as unknown as JsonObject)
    if (message.type === 'user') return this.user(message as unknown as JsonObject)
    if (message.type === 'result') return this.result(message)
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

  private assistant(message: JsonObject): HarnessEvent[] {
    const apiMessage = object(message.message)
    if (apiMessage === undefined || !Array.isArray(apiMessage.content)) return []
    if (typeof apiMessage.model === 'string') this.modelValue = apiMessage.model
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
        blocks.push({ type: 'tool-call', id: callId, name: block.name, arguments: json(block.input ?? {}) })
        if (!this.startedTools.has(block.id)) {
          this.startedTools.add(block.id)
          toolStarts.push({ type: 'tool-started', id: block.id, name: block.name, arguments: block.input ?? {} })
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
      events.push({
        type: 'tool-completed',
        id: block.tool_use_id,
        output: message.tool_use_result === undefined
          ? contentText(block.content)
          : json(message.tool_use_result),
        isError: block.is_error === true,
      })
    }
    return events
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

/** Validate the terminal SDK result without exposing its internal object graph. */
export function assertClaudeResult(message: SDKResultMessage): 'completed' | 'interrupted' {
  if (message.subtype === 'success' && !message.is_error && message.result.trim() !== '') {
    return 'completed'
  }
  const subtype = message.subtype
  const details = 'errors' in message && Array.isArray(message.errors) ? message.errors.join('; ') : ''
  throw new Error(`federated-harness: Claude Code turn failed (${subtype})${details === '' ? '' : `: ${details}`}`)
}
