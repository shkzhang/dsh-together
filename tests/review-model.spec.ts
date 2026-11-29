import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { automaticReviewModel, providerCatalog } from '../src/review-model.ts'

class FixtureCatalog extends Service {
  constructor(ctx: Context) { super(ctx, 'llm', true) }
  listProviders() {
    return ['unavailable', 'images', 'configured', 'deepseek-official'].map(id => ({ id, name: id }))
  }
  listModels = vi.fn(async (provider: string) => {
    if (provider === 'unavailable') throw new Error('offline')
    if (provider === 'images') return [{ id: 'image-only', name: 'Image only', inputModalities: ['image'] }]
    if (provider === 'configured') return [{ id: 'configured-text', name: 'Text', inputModalities: ['text'] }]
    return [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }]
  })
}

describe('automatic review model', () => {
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
