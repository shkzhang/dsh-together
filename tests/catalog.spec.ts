import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { HarnessCatalog, claudeModelsFromSupported, codexModelsFromList } from '../src/catalog.ts'
import type { HarnessModelInfo } from '../src/contracts.ts'

const codexPayload = {
  data: [
    {
      id: 'gpt-6-astra',
      model: 'gpt-6-astra',
      displayName: 'GPT-6-Astra',
      description: 'Our most capable model for complex, demanding work.',
      hidden: false,
      isDefault: true,
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' },
        { reasoningEffort: 'ultra', description: 'Maximum reasoning with automatic task delegation' },
      ],
    },
    {
      id: 'internal-preview',
      model: 'internal-preview',
      displayName: 'Internal preview',
      hidden: true,
      supportedReasoningEfforts: [],
    },
  ],
}

const claudePayload = [
  {
    value: 'opus',
    resolvedModel: 'deepseek-v4-pro[1m]',
    displayName: 'deepseek-v4-pro[1m]',
    description: 'Custom Opus model (1M context)',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    value: 'haiku',
    resolvedModel: 'deepseek-v4-flash',
    displayName: 'deepseek-v4-flash',
    description: 'Custom Haiku model',
    supportsEffort: false,
  },
]

describe('codexModelsFromList', () => {
  it('keeps visible models with their advertised efforts and hides the rest', () => {
    const models = codexModelsFromList(codexPayload)
    expect(models).toHaveLength(1)
    expect(models[0]).toEqual({
      id: 'gpt-6-astra',
      name: 'GPT-6-Astra',
      description: 'Our most capable model for complex, demanding work.',
      reasoningEfforts: [
        { id: 'low', name: 'low', description: 'Fast responses with lighter reasoning' },
        { id: 'ultra', name: 'ultra', description: 'Maximum reasoning with automatic task delegation' },
      ],
      defaultReasoningEffort: 'low',
    })
  })

  it('rejects a payload without a model list', () => {
    expect(codexModelsFromList({})).toEqual([])
    expect(codexModelsFromList(null)).toEqual([])
  })
})

describe('claudeModelsFromSupported', () => {
  it('maps alias rows to their wire model and effort levels', () => {
    const models = claudeModelsFromSupported(claudePayload)
    expect(models).toHaveLength(2)
    expect(models[0]).toMatchObject({
      id: 'opus',
      name: 'deepseek-v4-pro[1m]',
      resolvedModel: 'deepseek-v4-pro[1m]',
    })
    expect(models[0]?.reasoningEfforts?.map(effort => effort.id))
      .toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(models[1]?.reasoningEfforts).toBeUndefined()
  })
})

describe('HarnessCatalog', () => {
  const profileRows: readonly HarnessModelInfo[] = [{ id: 'profile-model', name: 'Profile model' }]

  it('probes once, serves the cache, and forces a new probe on refresh', async () => {
    const catalog = new HarnessCatalog()
    let probes = 0
    const probe = async (): Promise<readonly HarnessModelInfo[]> => {
      probes += 1
      return [{ id: `native-${probes}`, name: 'Native' }]
    }

    const first = await catalog.models('codex', probe, profileRows)
    const cached = await catalog.models('codex', probe, profileRows)
    const refreshed = await catalog.models('codex', probe, profileRows, { refresh: true })

    expect(probes).toBe(2)
    expect(first.source).toBe('native')
    expect(cached.models[0]?.id).toBe('native-1')
    expect(refreshed.models[0]?.id).toBe('native-2')
  })

  it('collapses concurrent probes for one Harness', async () => {
    const catalog = new HarnessCatalog()
    let probes = 0
    const probe = async (): Promise<readonly HarnessModelInfo[]> => {
      probes += 1
      await new Promise(resolve => setTimeout(resolve, 5))
      return [{ id: 'native', name: 'Native' }]
    }

    await Promise.all([
      catalog.models('claude', probe, profileRows),
      catalog.models('claude', probe, profileRows),
    ])

    expect(probes).toBe(1)
  })

  it('serves a disk snapshot before probing and refreshes it once per Harness after restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-model-catalog-'))
    const old = codexModelsFromList(codexPayload)
    const fresh = [{ id: 'refreshed', name: 'Refreshed' }]
    const manual = [{ id: 'manual', name: 'Manual' }]
    try {
      await new HarnessCatalog(root).models('codex', async () => old, profileRows)
      const host = new HarnessCatalog(root)
      let finish!: (rows: readonly HarnessModelInfo[]) => void
      const pending = new Promise<readonly HarnessModelInfo[]>(resolve => { finish = resolve })
      const probe = vi.fn(() => pending)
      const read = () => host.models('codex', probe, profileRows)
      const auto = () => host.models('codex', probe, profileRows, { refresh: 'if-stale' })
      expect(await read()).toMatchObject({ models: old, needsRefresh: true })
      expect(probe).not.toHaveBeenCalled()
      const first = auto()
      const second = auto()
      expect(await read()).toMatchObject({ models: old, needsRefresh: true })
      expect(probe).toHaveBeenCalledOnce()
      finish(fresh)
      expect(await first).toMatchObject({ models: fresh })
      expect(await second).toBe(await first)
      expect(await auto()).not.toHaveProperty('needsRefresh')
      expect(probe).toHaveBeenCalledOnce()
      const reopened = new HarnessCatalog(root)
      expect(await reopened.models('codex', probe, profileRows)).toMatchObject({ models: fresh, needsRefresh: true })
      expect(await reopened.models('codex', async () => manual, profileRows, { refresh: true })).toMatchObject({ models: manual })
      expect(await new HarnessCatalog(root).models('codex', probe, profileRows)).toMatchObject({ models: manual, needsRefresh: true })
      expect(probe).toHaveBeenCalledOnce()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('preserves native disk rows on probe failure and never persists profile fallback rows', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-model-catalog-'))
    const native = [{ id: 'stored', name: 'Stored' }]
    const fail = vi.fn(async () => { throw new Error('offline') })
    try {
      await new HarnessCatalog(root).models('codex', async () => native, profileRows)
      const host = new HarnessCatalog(root)
      const file = join(root, 'codex.json')
      const saved = await readFile(file, 'utf8')
      const refresh = (mode: 'if-stale' | true) => host.models('codex', fail, profileRows, { refresh: mode })
      const auto = refresh('if-stale')
      const manual = expect(refresh(true)).rejects.toThrow('offline')
      expect(await auto).toMatchObject({ models: native, source: 'native' })
      await manual
      expect(await refresh('if-stale')).not.toHaveProperty('needsRefresh')
      expect(fail).toHaveBeenCalledOnce()
      expect(await readFile(file, 'utf8')).toBe(saved)
      expect(await host.models('cursor', fail, profileRows)).toMatchObject({ source: 'profile', models: profileRows })
      await expect(readFile(join(root, 'cursor.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      await writeFile(join(root, 'cursor.json'), '{"version":1,"models":[null]}')
      expect(await new HarnessCatalog(root).models('cursor', async () => native, profileRows)).toMatchObject({ models: native, source: 'native' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('falls back to profile rows on a failed probe and reports it when refreshing', async () => {
    const catalog = new HarnessCatalog()
    const failing = async (): Promise<readonly HarnessModelInfo[]> => {
      throw new Error('sdk unavailable')
    }

    const fallback = await catalog.models('codex', failing, profileRows)
    expect(fallback.source).toBe('profile')
    expect(fallback.models).toEqual(profileRows)

    await expect(catalog.models('codex', failing, profileRows, { refresh: true }))
      .rejects.toThrow('sdk unavailable')
  })
})
