/**
 * Host Remote namespace that resolves native Harness model catalogs for the
 * Web client on demand, so the selector never needs a Session-log round trip.
 * @module dsh-federated-harness/remote
 */

import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { HarnessCatalog } from './catalog.ts'
import type { HarnessModelInfo } from './contracts.ts'
import { MODEL_INVOCATIONS, REMOTE_NAMESPACE, type FederatedModelsResult } from './invocations.ts'
import type { FederatedHarnessRuntime } from './runtime.ts'

export { MODEL_INVOCATIONS as INVOCATIONS, REMOTE_NAMESPACE, type FederatedModelsResult }

/** Host manifest registered through `ctx.typert.register`. */
export const TYPERT_MANIFEST = {
  package: 'dsh-federated-harness',
  face: 'host' as const,
  schemas: [],
  model: {
    services: [{
      key: REMOTE_NAMESPACE,
      exportName: 'FederatedHarnessCatalogService',
      description: 'Resolve the native Codex, Claude Code, and ZCode model catalogs with their reasoning effort levels.',
      tags: [],
      members: [
        { kind: 'method' as const, name: 'models', signature: 'models(harness: string, refresh: boolean): Promise<FederatedModelsResult>' },
      ],
      types: [],
    }],
    events: [],
    objects: [],
  },
  invocations: MODEL_INVOCATIONS,
}

/** Expose the plugin's native model catalogs to the connected clients. */
export class FederatedHarnessCatalogService extends TypertRemoteService {
  /**
   * @param ctx - owning Cordis Context.
   * @param runtime - router that owns the registered Harness providers.
   * @param catalog - shared probe cache.
   */
  constructor(
    ctx: Context,
    private readonly runtime: FederatedHarnessRuntime,
    private readonly catalog: HarnessCatalog,
  ) {
    super(ctx, REMOTE_NAMESPACE)
  }

  /**
   * Resolve one Harness catalog, probing the product interface on a cold or
   * refreshed cache.
   * @param harness - `codex`, `claude`, or `zcode`.
   * @param refresh - true forces a new probe and reports probe failures.
   * @returns Model rows with their reasoning effort levels, or a failure message.
   */
  async models(harness: string, refresh: boolean): Promise<FederatedModelsResult> {
    if (harness !== 'codex' && harness !== 'claude' && harness !== 'zcode') {
      return { ok: false, error: `federated-harness: unknown Harness ${JSON.stringify(harness)}` }
    }
    const provider = this.runtime.provider(harness)
    if (provider === undefined) {
      return { ok: false, error: `federated-harness: ${harness} is not enabled in this profile` }
    }
    // A provider with no product interface to enumerate models — ZCode selects
    // its model at the account level — keeps the profile rows as they were
    // configured; probing would relabel them as a native catalog.
    if (provider.listModels === undefined) {
      return {
        ok: true,
        models: [...provider.info.models] as HarnessModelInfo[],
        source: 'profile',
        fetchedAt: new Date().toISOString(),
      }
    }
    try {
      const entry = await this.catalog.models(
        harness,
        async () => await provider.listModels?.() ?? provider.info.models,
        provider.info.models,
        { refresh },
      )
      return {
        ok: true,
        models: [...entry.models] as HarnessModelInfo[],
        source: entry.source,
        fetchedAt: entry.fetchedAt,
      }
    } catch (error: unknown) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
}
