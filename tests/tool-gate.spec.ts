import { describe, expect, it } from 'vitest'
import { DEFAULT_GATED_TOOL_PREFIXES, gatedTool, requestReview } from '../src/tool-gate.ts'

describe('tool gate', () => {
  it('asks about MCP tools by default and leaves other tools alone', () => {
    expect(gatedTool('mcp__sub2api__search', DEFAULT_GATED_TOOL_PREFIXES)).toBe(true)
    expect(gatedTool('bash', DEFAULT_GATED_TOOL_PREFIXES)).toBe(false)
    expect(gatedTool('mcp__x__y', [])).toBe(false)
    // An empty prefix must never gate every tool.
    expect(gatedTool('bash', [''])).toBe(false)
  })

  it('names the tool in the ask the approval chain shows', () => {
    expect(requestReview('mcp__github__create_issue', { title: 'hi' })).toEqual({
      kind: 'ask',
      reason: 'mcp__github__create_issue needs a DSH decision before it runs \u2014 {"title":"hi"}',
    })
    expect(requestReview('bash', {})).toEqual({
      kind: 'ask',
      reason: 'bash needs a DSH decision before it runs',
    })
  })
})
