import { describe, expect, it } from 'vitest'
import { toolOutputParts } from '../src/client/tool-output-images.ts'

const jpegHeader = '/9j/4AAQSkZJRgAB'
const pngHeader = 'iVBORw0KGgoAAAAN'
const block = (mimeType: string, data: string) => JSON.stringify({ type: 'image', data, mimeType })

describe('flattened MCP image output', () => {
  it('keeps screenshot and state blocks in their original order', () => {
    expect(toolOutputParts(`${block('image/jpeg', jpegHeader)}\nWindow state\n${block('image/png', pngHeader)}`)).toEqual([
      { type: 'image', src: `data:image/jpeg;base64,${jpegHeader}` },
      { type: 'text', text: 'Window state' },
      { type: 'image', src: `data:image/png;base64,${pngHeader}` },
    ])
  })

  it.each([
    block('image/svg+xml', 'PHN2ZyBvbmxvYWQ9'),
    block('image/png', jpegHeader),
    block('image/jpeg', 'https://example.test/image.jpg'),
    block('image/jpeg', '========12345678'),
    '{"type":"image","data":"/9j/4AAQSkZJRgAB',
  ])('does not expose an unpreviewable image as text', output => {
    expect(toolOutputParts(output)).toEqual([{ type: 'image-unavailable' }])
  })

  it('preserves ordinary text and non-image JSON', () => {
    const text = 'Window\n\n{"type":"text","data":"image"}\n'
    expect(toolOutputParts(text)).toEqual([{ type: 'text', text }])
  })
})
