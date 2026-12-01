/** Model probes are on demand; publish their results to all pickers in this client. */
import type { ExternalHarnessId } from '../contracts.ts'
import type { FederatedModelsResult } from '../invocations.ts'

type CatalogUpdate = { readonly harness: ExternalHarnessId; readonly result: FederatedModelsResult }

/** A client-local subscription to successful native model reads. */
export type SubscribeNativeCatalog = (listener: (change: CatalogUpdate) => void) => () => void

/** @returns The publisher and subscription bound to one client runtime. */
export function createNativeCatalogEvents() {
  const listeners = new Set<(change: CatalogUpdate) => void>()
  const subscribe: SubscribeNativeCatalog = listener => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  return {
    subscribe,
    publish: (change: CatalogUpdate) => { for (const listener of listeners) listener(change) },
  }
}
