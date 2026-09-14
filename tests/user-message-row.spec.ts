import { describe, expect, it } from 'vitest'
import type { UserMessageNode } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { userMessageParts } from '../src/client/UserMessageRow.tsx'

/** One durable content block, built structurally: the fixtures pin what the row draws, not the brand of an id. */
type ContentBlock = UserMessageNode['content'][number]

const text = (value: string): ContentBlock => ({ type: 'text', text: value }) as unknown as ContentBlock

const image = (name: string): ContentBlock => ({
  type: 'image',
  attachment: { attachmentId: `sha256:${name}`, mediaType: 'image/png', bytes: 39_712, width: 728, height: 494, name },
}) as unknown as ContentBlock

const file = (name: string, bytes: number): ContentBlock => ({
  type: 'file',
  attachment: { attachmentId: `sha256:${name}`, name, bytes },
}) as unknown as ContentBlock

describe('userMessageParts', () => {
  it('draws a durable image and keeps the text beside it', () => {
    const parts = userMessageParts([image('shot.png'), text('为什么附件不显示')])
    expect(parts.text).toBe('为什么附件不显示')
    expect(parts.rest).toEqual([])
    expect(parts.attachments).toHaveLength(1)
    expect(parts.attachments[0]).toMatchObject({ type: 'image' })
  })

  it('presents a generic file with the name and byte count its card shows', () => {
    const parts = userMessageParts([file('notes.pdf', 2_048), text('看下这个')])
    expect(parts.attachments).toEqual([{ type: 'file', name: 'notes.pdf', bytes: 2_048 }])
  })

  it('returns a block no arm covers instead of counting it as an attachment', () => {
    const parts = userMessageParts([text('带上推理'), { type: 'reasoning', text: 'hidden' } as unknown as ContentBlock])
    expect(parts.attachments).toEqual([])
    expect(parts.rest).toHaveLength(1)
    expect(parts.text).toBe('带上推理')
  })
})
