import { describe, expect, it } from 'vitest'
import { historicalMcpResultText, mcpResultText } from '../src/mcp-result.ts'

describe('MCP result text', () => {
  it('renders a persisted Codex error envelope as the actual diagnostic', () => {
    const envelope = { content: [{ type: 'text', text: 'transcript export is not readable: ENOENT' }], structuredContent: null, _meta: null }
    expect(historicalMcpResultText(JSON.stringify(envelope, null, 2))).toBe('transcript export is not readable: ENOENT')
  })

  it('preserves ordered text, nontext blocks and structured content', () => {
    expect(mcpResultText({ content: [{ type: 'text', text: 'first' }, { type: 'resource_link', uri: 'file:///tmp/result' }, { type: 'text', text: 'last' }], structuredContent: { count: 2 } })).toMatchInlineSnapshot(`
      "first
      {\"type\":\"resource_link\",\"uri\":\"file:///tmp/result\"}
      last
      {\"count\":2}"
    `)
  })

  it('retains ordinary output and exposes protocol-error details', () => {
    expect(historicalMcpResultText('plain\ntext')).toBe('plain\ntext')
    expect(historicalMcpResultText('{"count":2}')).toBe('{"count":2}')
    expect(mcpResultText({ message: 'remote failure', code: -1, data: { reason: 'offline' } })).toBe('remote failure\n{"reason":"offline"}')
    expect(mcpResultText({ structuredContent: { count: 2 } })).toBe('{"structuredContent":{"count":2}}')
  })
})
