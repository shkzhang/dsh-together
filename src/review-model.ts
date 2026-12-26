/** Resolve automatic approval models from the composed DSH LLM service. */
import type { Context } from '@deepseek-ai/cordis'

/** One registered provider and the text models it advertises. */
export interface ProviderCatalogEntry {
  readonly id: string
  readonly name: string
  readonly models: readonly { readonly id: string; readonly name: string }[]
}

/** Shape of the `llm` service these routes read. */
interface LlmCatalogService {
  listProviders(): readonly { readonly id: string; readonly name: string }[]
  listModels(provider: string): Promise<readonly { readonly id: string; readonly name: string; readonly inputModalities?: readonly string[] }[]>
}

/**
 * How long one provider discovery stays fresh. The panel reads this on open;
 * provider discovery can reach a provider endpoint, so repeated opens must not
 * repeat it.
 */
const PROVIDER_CATALOG_TTL_MS = 60_000

/**
 * Build the reviewer's provider select from the composed LLM service.
 * @param ctx - Context owning the optional `llm` service.
 * @returns A loader whose cache is invalidated when the DSH provider registry changes.
 */
export function providerCatalog(ctx: Context): () => Promise<readonly ProviderCatalogEntry[]> {
  let cached: { readonly at: number; readonly value: readonly ProviderCatalogEntry[] } | undefined
  let pending: Promise<readonly ProviderCatalogEntry[]> | undefined
  let generation = 0
  ctx.on('llm/adapters-updated', () => {
    generation += 1
    cached = undefined
    pending = undefined
  })
  const load = async (): Promise<readonly ProviderCatalogEntry[]> => {
    const llm: LlmCatalogService | undefined = ctx.get('llm')
    if (typeof llm?.listProviders !== 'function' || typeof llm.listModels !== 'function') return []
    if (cached !== undefined && Date.now() - cached.at < PROVIDER_CATALOG_TTL_MS) return cached.value
    const started = generation
    pending ??= Promise.all(llm.listProviders().map(async (provider): Promise<ProviderCatalogEntry> => {
      let models: readonly { readonly id: string; readonly name: string }[] = []
      try {
        models = (await llm.listModels(provider.id))
          .filter(model => model.id !== '' && (model.inputModalities?.includes('text') ?? true))
          .map(model => ({ id: model.id, name: model.name }))
      } catch (error: unknown) {
        // The panel retains any explicitly configured model ID for this provider.
        ctx.logger.debug('federated-harness: model discovery failed for %s: %s', provider.id, String(error))
      }
      return { id: provider.id, name: provider.name, models }
    })).then(value => {
      if (started !== generation) return load()
      cached = { at: Date.now(), value }
      return value
    }).finally(() => { if (started === generation) pending = undefined })
    return pending
  }
  return load
}

/** Provider and model IDs suitable for a DSH text review call. */
export interface ReviewModel {
  readonly provider: string
  readonly model: string
}

/** Alias of {@link ReviewModel} for callers referencing a provider/model selection. */
export type ReviewModelSelection = ReviewModel

/**
 * @param providers - DSH's discovered, registered provider catalog in host order.
 * @returns The preferred DeepSeek route, the first advertised alternative, or no route.
 */
export function automaticReviewModel(providers: readonly ProviderCatalogEntry[]): ReviewModel | undefined {
  for (const id of ['deepseek-official', 'deepseek']) {
    const provider = providers.find(candidate => candidate.id.toLowerCase() === id)
    const model = provider?.models.find(candidate => candidate.id.toLowerCase() === 'deepseek-v4.1-flash')
    if (provider !== undefined && model !== undefined) return { provider: provider.id, model: model.id }
  }
  for (const provider of providers) {
    const first = provider.models[0]
    if (first !== undefined) return { provider: provider.id, model: first.id }
  }
  return undefined
}
