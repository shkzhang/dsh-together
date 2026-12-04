/** Portable result blocks accepted from Together's durable receipts and member replay data. */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function positive(value: unknown): boolean { return typeof value === 'number' && Number.isInteger(value) && value > 0 }

/** @param value - Durable JSON block. @returns Whether it is a supported text, reasoning, image or file result. */
export function isToolResultContent(value: unknown): value is ContentBlock {
  const block = object(value)
  if (block?.type === 'text' || block?.type === 'reasoning') return typeof block.text === 'string'
  if (block?.type !== 'image' && block?.type !== 'file') return false
  const attachment = object(block.attachment)
  if (typeof attachment?.attachmentId !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(attachment.attachmentId)) return false
  if (typeof attachment.bytes !== 'number' || !Number.isInteger(attachment.bytes) || attachment.bytes < 0) return false
  if (attachment.name !== undefined && typeof attachment.name !== 'string') return false
  if (block.type === 'file') return typeof attachment.name === 'string'
  return ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(String(attachment.mediaType))
    && positive(attachment.width) && positive(attachment.height)
    && (block.offloaded === undefined || block.offloaded === true)
}

/** @param value - Replay result blocks. @returns The complete supported list, or undefined without a partial projection. */
export function parseToolResultContent(value: unknown): ContentBlock[] | undefined {
  return Array.isArray(value) && value.every(isToolResultContent) ? value : undefined
}
