import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const serverPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'mcp-server', 'federated-mcp.mjs')

/**
 * A refused shared-tool call explains itself in `text` on the dedicated paths
 * (goal update, skill read) and in `error` on the registry path. Reading only
 * one of the two replaced every such refusal with "unknown error", which is
 * what a user saw instead of the reason.
 */
describe('federated MCP server failure text', () => {
  const source = readFileSync(serverPath, 'utf8')

  it('prefers the reported error and falls back to the explanatory text', () => {
    expect(source).toContain('typeof response.error === "string"')
    expect(source).toContain('typeof response.text === "string"')
  })

  it('never reduces a refusal to the bare placeholder alone', () => {
    const usesReason = /DSH tool failed: \$\{reason\}/.test(source)
    expect(usesReason).toBe(true)
  })
})
