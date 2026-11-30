import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { automaticReviewModel, providerCatalog } from '../src/review-model.ts'

class FixtureCatalog extends Service {
  constructor(ctx: Context) { super(ctx, 'llm', true) }
  providers = ['unavailable', 'images', 'configured', 'deepseek-official']
  listProviders() {
    return this.providers.map(id => ({ id, name: id }))
  }
  listModels = vi.fn(async (provider: string) => {
    if (provider === 'unavailable') throw new Error('offline')
    if (provider === 'images') return [{ id: 'image-only', name: 'Image only', inputModalities: ['image'] }]
    if (provider === 'configured') return [{ id: 'configured-text', name: 'Text', inputModalities: ['text'] }]
    return [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }]
  })
}

describe('automatic review model', () => {
  it('refreshes immediately on registry commits, including replacing a model under the same provider ID', async () => {
    const ctx = new Context()
    try {
      const service = new FixtureCatalog(ctx)
      service.providers = ['configured']
      const load = providerCatalog(ctx)
      expect((await load())[0]?.models[0]?.id).toBe('configured-text')
      service.listModels.mockResolvedValueOnce([{ id: 'updated', name: 'Updated' }])
      ctx.emit('llm/adapters-updated')
      expect((await load())[0]?.models[0]?.id).toBe('updated')
      service.providers = []
      ctx.emit('llm/adapters-updated')
      expect(await load()).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('does not serve an in-flight stale discovery after a registry change', async () => {
    const ctx = new Context()
    try {
      const service = new FixtureCatalog(ctx)
      service.providers = ['configured']
      const stale = Promise.withResolvers<{ id: string; name: string }[]>()
      service.listModels.mockReturnValueOnce(stale.promise)
      const load = providerCatalog(ctx)
      const oldResult = load()
      service.providers = ['deepseek-official']
      ctx.emit('llm/adapters-updated')
      const fresh = await load()
      stale.resolve([{ id: 'obsolete', name: 'Obsolete' }])
      expect(fresh.map(row => row.id)).toEqual(['deepseek-official'])
      expect(await oldResult).toBe(fresh)
      expect(await load()).toBe(fresh)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('uses the first usable registered text model when the preferred model is absent', async () => {
    const ctx = new Context()
    const service = new FixtureCatalog(ctx)
    try {
      const load = providerCatalog(ctx)
      const [a, b] = await Promise.all([load(), load()])
      expect(a).toBe(b)
      expect(service.listModels).toHaveBeenCalledTimes(4)
      expect(a.slice(0, 2).map(provider => provider.models)).toEqual([[], []])
      expect(automaticReviewModel(a)).toEqual({ provider: 'configured', model: 'configured-text' })
      expect(automaticReviewModel(a.slice(0, 2))).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
