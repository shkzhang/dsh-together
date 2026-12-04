import { describe, expect, it } from 'vitest'
import { executeDshTool, sharedDshToolName } from '../src/shared-tool-catalog.ts'
import type { ServiceLookup } from '../src/permissions.ts'

/**
 * The tool service settles complete BATCHES: `execute` takes
 * `{ calls: [{ id, name, arguments }] }` and answers `{ results: [{ callId,
 * result }] }`. A shared call is a one-element batch. Handing it a bare call —
 * `{ callId, name, arguments }` — left `input.calls` undefined inside the
 * scheduler, which then failed on `calls.map` before any body ran, so every
 * shared tool came back as a batch failure with an unreadable reason.
 */
function lookupOf(execute: (input: unknown) => Promise<unknown>): ServiceLookup {
  return { get: (name: string) => (name === 'tools' ? { schemas: () => [], execute } : undefined) } as unknown as ServiceLookup
}

const signal = new AbortController().signal

describe('shared tool execution', () => {
  it('passes the call as a one-element batch', async () => {
    let seen: { calls?: { id: string; name: string; arguments: unknown }[] } | undefined
    const lookup = lookupOf(async (input) => {
      seen = input as typeof seen
      return { results: [{ callId: 'dsh-shared-1', result: { content: [{ type: 'text', text: 'job started' }] } }] }
    })
    const outcome = await executeDshTool(lookup, {
      name: 'bash',
      arguments: { command: 'echo hi' },
      signal,
      callId: 'dsh-shared-1',
    })
    expect(seen?.calls).toEqual([{ id: 'dsh-shared-1', name: 'bash', arguments: { command: 'echo hi' } }])
    expect(outcome).toEqual({ ok: true, text: 'job started', content: [{ type: 'text', text: 'job started' }] })
  })

  it('reads the settled result out of the batch', async () => {
    const lookup = lookupOf(async () => ({
      results: [{ callId: 'other', result: { content: [{ type: 'text', text: 'wrong call' }] } },
        { callId: 'dsh-shared-2', result: { isError: true, content: [{ type: 'text', text: 'denied by a gate' }] } }],
    }))
    const outcome = await executeDshTool(lookup, { name: 'render_ui', arguments: {}, signal, callId: 'dsh-shared-2' })
    expect(outcome).toEqual({ ok: false, text: 'denied by a gate', content: [{ type: 'text', text: 'denied by a gate' }] })
  })

  it('reports a missing result instead of inventing one', async () => {
    const lookup = lookupOf(async () => ({ results: [] }))
    const outcome = await executeDshTool(lookup, { name: 'render_ui', arguments: {}, signal, callId: 'dsh-shared-3' })
    expect(outcome.ok).toBe(false)
    expect(outcome.text).toContain('no result')
  })

  it('preserves original content and metadata on both success and failure', async () => {
    const meta = { id: 'art-abcd1234', version: 1 }
    const ok = await executeDshTool(lookupOf(async () => ({
      results: [{ callId: 'dsh-shared-4', result: { content: [{ type: 'text', text: 'Created' }], meta } }],
    })), { name: 'artifact', arguments: {}, signal, callId: 'dsh-shared-4' })
    expect(ok).toEqual({ ok: true, text: 'Created', content: [{ type: 'text', text: 'Created' }], meta })
    const failed = await executeDshTool(lookupOf(async () => ({
      results: [{ callId: 'dsh-shared-5', result: { isError: true, content: [{ type: 'text', text: 'bad source' }], meta } }],
    })), { name: 'artifact', arguments: {}, signal, callId: 'dsh-shared-5' })
    expect(failed).toEqual({ ok: false, text: 'bad source', content: [{ type: 'text', text: 'bad source' }], meta })
  })
})

describe('shared tool names', () => {
  it.each([
    ['codex', 'mcp__dsh_federated__dsh_tool_artifact', 'artifact'],
    ['claude', 'mcp__dsh-federated__dsh_tool_artifact', 'artifact'],
    ['zcode', 'dsh_tool_artifact', 'artifact'],
    ['zcode', 'mcp__dsh_federated__dsh_tool_render_ui', 'render_ui'],
    ['codex', 'dsh_tool_artifact', undefined],
    ['claude', 'mcp__other__dsh_tool_artifact', undefined],
    ['codex', 'mcp__dsh_federated__dsh_tool_', undefined],
    ['codex', 'mcp__dsh_federated__dsh_skill_read', undefined],
  ] as const)('%s reports %s as %s', (harness, name, expected) => {
    expect(sharedDshToolName(harness, name)).toBe(expected)
  })
})
