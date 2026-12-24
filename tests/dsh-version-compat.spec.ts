import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { createLlmError } from '../src/harness-errors.ts'
import { dshToolCatalog } from '../src/shared-tool-catalog.ts'
import { fetchDshModelCatalog } from '../src/client/index.tsx'

describe('DSH 0.2.x, 0.3.x, and 0.4.0-* compatibility', () => {
  it('declares engines.dsh and peerDependencies covering 0.2.2-rc.5 through 0.4.0-* prereleases', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      engines?: { dsh?: string }
      peerDependencies?: Record<string, string>
    }
    expect(manifest.engines?.dsh).toBe('>=0.2.2-rc.5 <0.4.0-0 || >=0.4.0-0 <0.4.0')
    const dshPeers = Object.entries(manifest.peerDependencies ?? {}).filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
    expect(dshPeers.length).toBeGreaterThan(0)
    for (const [name, range] of dshPeers) {
      expect(range, `${name} should allow 0.4.0-* prereleases`).toContain('>=0.4.0-0 <0.4.0')
      expect(range, `${name} should not open all of 0.4.x`).not.toContain('<0.5.0-0')
      expect(range, `${name} should not cap at <0.3.0-0`).not.toContain('<0.3.0-0')
    }
  })

  it('reads tools from tools.getAll() when tools.schemas() is absent (DSH 0.3+)', () => {
    const getAll = vi.fn(() => [
      { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'minimal_tool' },
    ])
    const lookup = { get: (key: string) => key === 'tools' ? { getAll } : undefined }
    const agent = { id: 'agent-1' }
    const entries = dshToolCatalog(lookup, agent)
    expect(getAll).toHaveBeenCalledWith(agent)
    expect(entries).toEqual([
      { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'minimal_tool', description: '', parameters: { type: 'object', properties: {} } },
    ])
  })

  it('prefers tools.schemas() when available (DSH 0.2.x)', () => {
    const schemas = vi.fn(() => [{ name: 'legacy_tool', description: 'Legacy', parameters: { type: 'object' } }])
    const getAll = vi.fn(() => [{ name: 'new_tool', description: 'New', parameters: { type: 'object' } }])
    const lookup = { get: (key: string) => key === 'tools' ? { schemas, getAll } : undefined }
    const entries = dshToolCatalog(lookup)
    expect(schemas).toHaveBeenCalledTimes(1)
    expect(getAll).not.toHaveBeenCalled()
    expect(entries.map(e => e.name)).toEqual(['legacy_tool'])
  })

  it('prefers remote.models.catalog() (DSH 0.3+) and falls back to remote.session.modelCatalog() (DSH 0.2.x)', async () => {
    const v030Catalog = { groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek' }] }], failures: [] }
    const modelsCatalog = vi.fn(async () => ({ ok: true as const, value: v030Catalog }))
    const sessionCatalog = vi.fn(async () => ({ ok: true as const, value: { groups: [], failures: [] } }))

    const fromNew = await fetchDshModelCatalog({
      get: (name: string) => name === 'remote.models' ? { catalog: modelsCatalog } : undefined,
      remote: { session: { modelCatalog: sessionCatalog } },
    })
    expect(fromNew).toEqual(v030Catalog)
    expect(modelsCatalog).toHaveBeenCalledTimes(1)
    expect(sessionCatalog).not.toHaveBeenCalled()

    const v022Catalog = { groups: [{ id: 'legacy', name: 'Legacy', models: [{ id: 'm1', name: 'M1' }] }], failures: [] }
    const legacyCall = vi.fn(async () => ({ ok: true as const, value: v022Catalog }))
    const fromLegacy = await fetchDshModelCatalog({
      get: () => undefined,
      remote: { session: { modelCatalog: legacyCall } },
    })
    expect(fromLegacy).toEqual(v022Catalog)
    expect(legacyCall).toHaveBeenCalledTimes(1)
  })

  it('constructs custom-code LlmError instances cleanly', () => {
    const cause = new Error('boom')
    const err = createLlmError('ACP frame too large', 'FEDERATED_HARNESS_PROTOCOL', { cause })
    expect(err.message).toBe('ACP frame too large')
    expect(err.code).toBe('FEDERATED_HARNESS_PROTOCOL')
    expect(err.cause).toBe(cause)
  })
})
