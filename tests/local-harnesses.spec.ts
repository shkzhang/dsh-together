import { describe, expect, it, vi } from 'vitest'
import type { ExternalHarnessId, HarnessProvider, HarnessRuntimeDetails } from '../src/contracts.ts'
import { discoverLocalHarnesses } from '../src/local-harnesses.ts'

function provider(id: ExternalHarnessId, inspect: () => HarnessRuntimeDetails): HarnessProvider {
  return {
    info: { id, name: id, transport: 'managed-cli', models: [], capabilities: [] },
    inspectRuntime: vi.fn(async () => inspect()),
    listModels: vi.fn(async () => []),
    runTurn: vi.fn(async () => { throw new Error('startup must not run a turn') }),
  }
}

describe('local Harness discovery', () => {
  it('only resolves registered runtimes and isolates an unavailable adapter', async () => {
    const cursor = provider('cursor', () => ({ status: 'resolved' }))
    const codex = provider('codex', () => ({ status: 'unavailable' }))
    const grok = provider('grok', () => { throw new Error('runtime resolution failed') })
    await expect(discoverLocalHarnesses([cursor, codex, grok])).resolves.toEqual(['cursor'])
    for (const adapter of [cursor, codex, grok]) {
      expect(adapter.inspectRuntime).toHaveBeenCalledExactlyOnceWith(false)
      expect(adapter.listModels).not.toHaveBeenCalled()
      expect(adapter.runTurn).not.toHaveBeenCalled()
    }
  })
})
