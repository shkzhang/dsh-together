import { describe, expect, it } from 'vitest'
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { ClaudeTurnInput } from '../src/providers/claude.ts'

function message(text: string): SDKUserMessage {
  return {
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text }] },
  }
}

function textOf(value: SDKUserMessage): string {
  const content = value.message.content
  if (typeof content === 'string') return content
  return content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

describe('ClaudeTurnInput', () => {
  it('yields its first message, then each mid-turn message, then finishes', async () => {
    const input = new ClaudeTurnInput(message('first'))
    const iterator = input[Symbol.asyncIterator]()

    const head = await iterator.next()
    expect(textOf(head.value as SDKUserMessage)).toBe('first')

    input.push(message('steered once'))
    const steered = await iterator.next()
    expect(textOf(steered.value as SDKUserMessage)).toBe('steered once')

    input.push(message('steered twice'))
    input.close()
    const last = await iterator.next()
    expect(textOf(last.value as SDKUserMessage)).toBe('steered twice')
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
  })

  it('refuses input once the turn stopped accepting it', () => {
    const input = new ClaudeTurnInput(message('first'))
    input.close()
    expect(() => input.push(message('late'))).toThrow(/stopped accepting input/u)
  })
})
