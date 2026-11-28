/** Interpret raster image blocks in a flattened MCP result for display only. */

export type ToolOutputPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly src: string }
  | { readonly type: 'image-unavailable' }

const IMAGE_HEAD = /^\s*\{\s*"type"\s*:\s*"image"\s*,\s*"data"\s*:\s*"/u

/** @param text - a result line. @returns whether it starts with a flattened MCP image block. */
export function startsWithToolImage(text: string): boolean {
  return IMAGE_HEAD.test(text)
}

function rasterHeader(mimeType: string, header: string): boolean {
  switch (mimeType) {
    case 'image/jpeg': return header.startsWith('\xff\xd8\xff')
    case 'image/png': return header.startsWith('\x89PNG\r\n\x1a\n')
    case 'image/gif': return header.startsWith('GIF87a') || header.startsWith('GIF89a')
    case 'image/webp': return header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP'
    default: return false
  }
}

function imagePart(line: string): ToolOutputPart | undefined {
  if (!line.trimStart().startsWith('{') || !line.includes('"image"') || !line.includes('"data"')) return undefined
  let block: unknown
  try {
    block = JSON.parse(line)
  } catch (error) {
    // A truncated payload has no preview; unrelated malformed text is still text.
    return startsWithToolImage(line) ? { type: 'image-unavailable' } : undefined
  }
  if (typeof block !== 'object' || block === null || !('type' in block) || block.type !== 'image' || !('data' in block)) return undefined
  const { data } = block
  const mimeType = 'mimeType' in block ? block.mimeType : undefined
  // Restrict local previews to bounded raster payloads, never arbitrary URLs or SVG.
  if (typeof mimeType === 'string' && typeof data === 'string' && data.length >= 16
    && data.length <= 14_000_000 && data.length % 4 === 0
    && !/[^A-Za-z0-9+/=]/u.test(data) && !data.replace(/={1,2}$/u, '').includes('=')) {
    const header = atob(data.slice(0, 16))
    if (rasterHeader(mimeType, header)) return { type: 'image', src: `data:${mimeType};base64,${data}` }
  }
  return { type: 'image-unavailable' }
}

/**
 * Split flattened MCP output without interpreting ordinary text as markup.
 * @param output - persisted MCP display text, one serialized result block per image line.
 * @returns text and raster previews in their original order.
 */
export function toolOutputParts(output: string): readonly ToolOutputPart[] {
  const parts: ToolOutputPart[] = []
  let text: string[] = []
  for (const line of output.split('\n')) {
    const image = imagePart(line)
    if (image === undefined) {
      text.push(line)
      continue
    }
    if (text.length > 0) parts.push({ type: 'text', text: text.join('\n') })
    parts.push(image)
    text = []
  }
  if (text.length > 0) parts.push({ type: 'text', text: text.join('\n') })
  return parts
}
