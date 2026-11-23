/** Readable MCP results shared by Codex projection and historical plugin cards. */

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Extract MCP text blocks or a protocol error message without a JSON wrapper.
 * @param value - decoded Codex MCP result or error; nontext blocks remain serialized.
 * @returns readable output; structured-only results retain their JSON data.
 */
export function mcpResultText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value == null) return ''
  const object = record(value)
  if (object === undefined) return JSON.stringify(value) ?? ''
  if (typeof object.message === 'string') {
    return object.data == null ? object.message : `${object.message}\n${JSON.stringify(object.data)}`
  }
  if (!Array.isArray(object.content)) return JSON.stringify(value)
  const parts = object.content.map((block: unknown) => {
    const entry = record(block)
    return entry?.type === 'text' && typeof entry.text === 'string' ? entry.text : JSON.stringify(block)
  })
  if (object.structuredContent != null) parts.push(JSON.stringify(object.structuredContent))
  return parts.filter(part => part !== undefined && part !== '').join('\n')
}

/**
 * Decode an old card's serialized MCP envelope without changing plain tool text.
 * @param text - persisted text from a federated MCP tool result.
 * @returns readable text for recognized MCP envelopes, otherwise the original text.
 */
export function historicalMcpResultText(text: string): string {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    // Ordinary tool text is not JSON and remains the tool's authored output.
    return text
  }
  const object = record(value)
  return object !== undefined && (Array.isArray(object.content) || typeof object.message === 'string')
    ? mcpResultText(value)
    : text
}

/** Extract a successful GenUI receipt from plain text or a provider's serialized MCP content. */
export function genuiReceipt(output: string): string | undefined {
  let text = output.trim()
  if (text.startsWith('{') || text.startsWith('[') && !text.startsWith('[genui-render]')) {
    let decoded: unknown
    try { decoded = JSON.parse(text) } catch (error) { return undefined /* not an MCP envelope */ }
    const envelope = record(decoded)
    if (envelope?.isError === true) return undefined
    text = mcpResultText(Array.isArray(decoded) ? { content: decoded } : decoded).trim()
  }
  return /^\[genui-render\]\r?\nstatus=rendered(?:\r?\n|$)/u.test(text) ? text : undefined
}
