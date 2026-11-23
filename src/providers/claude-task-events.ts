/** Claude task telemetry and identification of its legacy transcript rows. */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { Message } from '@deepseek-ai/dsh-llm'
import type {} from '../contracts.ts'

const TASK_LIFECYCLE = ['task_started', 'task_progress', 'task_updated', 'task_notification'] as const

/** Task frames that update a job rather than entering the conversation. */
export type ClaudeTaskFrame = Extract<SDKMessage, { subtype: typeof TASK_LIFECYCLE[number] }>

/**
 * Identify task lifecycle events from the SDK.
 * @param message - frame yielded by the SDK connection.
 * @returns Whether the message carries a task-run update.
 */
export function isClaudeTaskFrame(message: SDKMessage): message is ClaudeTaskFrame {
  return message.type === 'system' && TASK_LIFECYCLE.some(subtype => subtype === message.subtype)
}

/**
 * Identify Claude status frames that are not model input.
 * @param message - frame yielded by the SDK connection.
 * @returns Whether the frame must stay off the conversation surface.
 */
export function isClaudeTelemetry(message: SDKMessage): boolean {
  return isClaudeTaskFrame(message) || message.type === 'system'
    && (message.subtype === 'background_tasks_changed' || message.subtype === 'session_state_changed')
}

/**
 * Exclude legacy Claude telemetry from handoff without rewriting session history.
 * @param message - stored message offered to a handoff projection.
 * @returns Whether the handoff can include this message.
 */
export function isHandoffMessage(message: Message): boolean {
  const source = message.source
  if (message.role !== 'user' || source.kind !== 'federated-background' || source.harness !== 'claude'
    || source.form !== 'notice' || source.nativeId === undefined || source.continuation !== undefined
    || message.content.length !== 1 || message.content[0]?.type !== 'text') return true
  let value: unknown
  try {
    value = JSON.parse(message.content[0].text)
  } catch (error: unknown) {
    // Native model input can be plain text rather than a serialized SDK frame.
    if (error instanceof SyntaxError) return true
    throw error
  }
  if (typeof value !== 'object' || value === null || !('type' in value) || value.type !== 'system'
    || !('uuid' in value) || value.uuid !== source.nativeId || !('subtype' in value)) return true
  const subtype = value.subtype
  return subtype !== 'background_tasks_changed' && subtype !== 'session_state_changed'
    && !(TASK_LIFECYCLE.some(taskSubtype => taskSubtype === subtype) && 'task_id' in value && typeof value.task_id === 'string')
}
