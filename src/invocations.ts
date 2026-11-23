/**
 * Wire contract shared verbatim by the Host model service and the Client
 * descriptors: namespace, codecs, and invocation descriptors with no runtime
 * dependency beyond the type-only protocol import.
 * @module dsh-federated-harness/invocations
 */

import type { InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol'
import type { HarnessModelInfo } from './contracts.ts'

/** Wire namespace shared by the Host service and the Client descriptors. */
export const REMOTE_NAMESPACE = 'federatedHarnessModels'

/** One catalog answer: model rows plus their provenance, or a failure message. */
export interface FederatedModelsResult {
  readonly ok: boolean
  readonly models?: readonly HarnessModelInfo[]
  readonly source?: 'native' | 'profile'
  readonly fetchedAt?: string
  readonly error?: string
}

function parseString(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('expected a string')
  return value
}

function parseBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new TypeError('expected a boolean')
  return value
}

function parseModelsResult(value: unknown): FederatedModelsResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('expected a models result object')
  }
  const record = value as Record<string, unknown>
  if (typeof record.ok !== 'boolean') throw new TypeError("expected an { ok } result envelope")
  if (record.models !== undefined && !Array.isArray(record.models)) {
    throw new TypeError('expected models to be an array')
  }
  return value as FederatedModelsResult
}

const codec = <T>(typeSymbol: string, parse: (value: unknown) => T) =>
  ({ mode: 'strict' as const, typeSymbol: `dsh-federated-harness#${typeSymbol}`, create: () => ({ parse }) })

/**
 * Host HTTP routes the browser half reads and writes. Declared here, beside
 * the Remote descriptors, because both halves of the plugin share this module
 * and the client must not import the host route module.
 */
export const CONTROL_ROUTE_PREFIX = '/api/federated-harness'

/** Settings route the auto-approve panel loads and saves through. */
export const AUTO_APPROVE_SETTINGS_ROUTE = `${CONTROL_ROUTE_PREFIX}/auto-approve`

/** Individual DSH registry entries for exact approval rules. */
export const APPROVAL_TOOL_CATALOG_ROUTE = `${AUTO_APPROVE_SETTINGS_ROUTE}/tools`

/** Review feed route the transcript rows poll. */
export const AUTO_APPROVE_REVIEWS_ROUTE = `${CONTROL_ROUTE_PREFIX}/auto-approve/reviews`

/** Shared Harness settings endpoint, distinct from reviewer model discovery. */
export const BRIDGE_SETTINGS_ROUTE = '/federated-harness/api/remote-bridge/settings'

/** Optional tools the user may share with external Harnesses. */
export const SHARED_TOOLS_CATALOG_ROUTE = '/federated-harness/api/shared-tools/catalog'

/** Client-mountable descriptors for the model catalog namespace. */
export const MODEL_INVOCATIONS: readonly InvocationDescriptor[] = [{
  id: 'dsh-federated-harness#federatedHarnessModels/models',
  service: REMOTE_NAMESPACE,
  namespace: REMOTE_NAMESPACE,
  method: 'models',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'harness', wire: 'harness', source: 'json', codec: codec('HarnessId', parseString) },
    { name: 'refresh', wire: 'refresh', source: 'json', codec: codec('Boolean', parseBoolean) },
  ],
  result: codec('ModelsResult', parseModelsResult),
}]
