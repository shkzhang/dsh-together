import { nativeContextSchema } from './native-context-view.ts'
import { parseNativeQuota } from './native-quota.ts'
/**
 * Wire contract shared verbatim by the Host model service and the Client
 * descriptors: namespace, codecs, and invocation descriptors with no runtime
 * dependency beyond the type-only protocol import.
 * @module dsh-together/invocations
 */

import type { InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol'
import type { ExternalHarnessId, HarnessModelInfo, HarnessRuntimeDetails, HarnessProviderInfo, HarnessSelection, InstructionDeliveryChannel } from './contracts.ts'
import { isExternalHarness, isHarness } from './harness-ids.ts'
import type { AcpProbeError } from './providers/acp-connection.ts'
import type { CommandDiscovery } from './session-commands.ts'
import { parseMemberActivityRows, type MemberActivitySnapshot } from './team-activity.ts'

/** A local diagnostic for a submitted message, native instruction, or rule file. */
export type InstructionTrace = {
  readonly harness: ExternalHarnessId
  readonly channel: InstructionDeliveryChannel
  readonly text: string
} | {
  readonly harness: ExternalHarnessId
  readonly channel: 'message'
  readonly textBlocks: readonly string[]
  readonly attachments: readonly {
    readonly mediaType: string
    readonly sizeBytes: number
    readonly name?: string
  }[]
}

function parseTraceAttachment(value: unknown) {
  if (typeof value !== 'object' || value === null || !('mediaType' in value) || typeof value.mediaType !== 'string'
    || !('sizeBytes' in value) || typeof value.sizeBytes !== 'number' || !Number.isSafeInteger(value.sizeBytes) || value.sizeBytes < 0) {
    throw new TypeError('Invalid outgoing attachment metadata')
  }
  const attachment = { mediaType: value.mediaType, sizeBytes: value.sizeBytes }
  if (!('name' in value)) return attachment
  const { name } = value
  if (typeof name !== 'string') throw new TypeError('Invalid outgoing attachment name')
  return { ...attachment, name }
}

/**
 * Validate traces read from local storage or returned by the host.
 * @param value - Saved or RPC-decoded records.
 * @returns Local diagnostics, including older instruction-only rows.
 */
export function parseInstructionTraces(value: unknown): readonly InstructionTrace[] {
  if (!Array.isArray(value)) throw new TypeError('Expected a list of instruction traces')
  return value.map((item: unknown) => {
    if (typeof item !== 'object' || item === null || !('harness' in item) || !isExternalHarness(item.harness)
      || !('channel' in item)) throw new TypeError('Invalid instruction trace')
    const { harness, channel } = item
    if (channel === 'message') {
      if (!('textBlocks' in item) || !Array.isArray(item.textBlocks)
        || !('attachments' in item) || !Array.isArray(item.attachments)) throw new TypeError('Invalid outgoing message')
      const textBlocks = item.textBlocks.map((block: unknown) => {
        if (typeof block !== 'string') throw new TypeError('Invalid outgoing text block')
        return block
      })
      return { harness, channel, textBlocks, attachments: item.attachments.map(parseTraceAttachment) }
    }
    if (!('text' in item) || typeof item.text !== 'string') throw new TypeError('Invalid instruction trace text')
    const { text } = item
    if (channel !== 'system' && channel !== 'retained' && channel !== 'rules' && channel !== 'prefix') {
      throw new TypeError('Unknown instruction delivery channel')
    }
    return { harness, channel, text }
  })
}

function parseTraceTurn(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new TypeError('Invalid instruction trace turn')
  return value
}

/** Wire namespace shared by the Host service and the Client descriptors. */
export const REMOTE_NAMESPACE = 'federatedHarnessModels'

/** Read cached rows, force a probe, or refresh a snapshot restored from disk. */
export type ModelCatalogRefresh = boolean | 'if-stale'

/** One catalog answer: model rows plus their provenance, or a failure message. */
export interface FederatedModelsResult {
  readonly ok: boolean
  readonly models?: readonly HarnessModelInfo[]
  readonly source?: 'native' | 'profile'
  readonly fetchedAt?: string
  readonly needsRefresh?: true
  readonly errorCode?: 'authentication-required' | AcpProbeError['errorCode']
  readonly error?: string
}

/** Settings data for one adapter, excluding credentials and launch arguments. */
export interface FederatedRuntimeStatus {
  readonly profileEnabled: boolean
  readonly enabledAtLoad: boolean
  readonly registered: boolean
  readonly transport?: HarnessProviderInfo['transport']
  readonly profileModel?: string
  readonly runtime?: HarnessRuntimeDetails
  readonly cliInstallEnabled?: boolean
  readonly runtimePathEditable?: boolean
  readonly appliedRuntimePath?: string
}

function parseRuntimeStatus(value: unknown): FederatedRuntimeStatus {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('expected a Harness status object')
  const row = value as Record<string, unknown>
  const { transport, profileModel, runtime } = row
  if (transport !== undefined && transport !== 'managed-cli' && transport !== 'managed-sdk' && transport !== 'attached-native-host') {
    throw new TypeError('unknown Harness transport')
  }
  let details: HarnessRuntimeDetails | undefined
  if (runtime !== undefined) {
    if (typeof runtime !== 'object' || runtime === null || Array.isArray(runtime)) throw new TypeError('expected local runtime details')
    const { status, source, executable, version, sdkVersion, windowsWrapper } = runtime as Record<string, unknown>
    if (status !== 'resolved' && status !== 'verified' && status !== 'unavailable' && status !== 'probe-failed') {
      throw new TypeError('unknown local runtime status')
    }
    if (source !== undefined && source !== 'managed' && source !== 'explicit' && source !== 'env' && source !== 'path' && source !== 'bundled' && source !== 'sdk' && source !== 'app') {
      throw new TypeError('unknown local runtime source')
    }
    details = {
      status,
      ...(source === undefined ? {} : { source }),
      ...(executable === undefined ? {} : { executable: parseString(executable) }),
      ...(version === undefined ? {} : { version: parseString(version) }),
      ...(sdkVersion === undefined ? {} : { sdkVersion: parseString(sdkVersion) }),
      ...(windowsWrapper === undefined ? {} : { windowsWrapper: parseBoolean(windowsWrapper) }),
    }
  }
  return {
    profileEnabled: parseBoolean(row.profileEnabled),
    enabledAtLoad: parseBoolean(row.enabledAtLoad),
    registered: parseBoolean(row.registered),
    ...(row.cliInstallEnabled === undefined ? {} : { cliInstallEnabled: parseBoolean(row.cliInstallEnabled) }),
    ...(row.runtimePathEditable === undefined ? {} : { runtimePathEditable: parseBoolean(row.runtimePathEditable) }),
    ...(row.appliedRuntimePath === undefined ? {} : { appliedRuntimePath: parseString(row.appliedRuntimePath) }),
    ...(transport === undefined ? {} : { transport }),
    ...(profileModel === undefined ? {} : { profileModel: parseString(profileModel) }),
    ...(details === undefined ? {} : { runtime: details }),
  }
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
  if (record.needsRefresh !== undefined && record.needsRefresh !== true) throw new TypeError('expected needsRefresh to be true if present')
  if (record.models !== undefined && !Array.isArray(record.models)) {
    throw new TypeError('expected models to be an array')
  }
  return value as FederatedModelsResult
}

function parseHarnessSelection(value: unknown): HarnessSelection {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('expected a Harness selection object')
  }
  const row = value as Record<string, unknown>
  if (typeof row.harness !== 'string' || !isHarness(row.harness)) {
    throw new TypeError('invalid Harness id in selection')
  }
  if (row.mode !== 'default' && row.mode !== 'plan') {
    throw new TypeError('invalid Harness mode in selection')
  }
  if (row.model !== undefined && (typeof row.model !== 'string' || row.model.length === 0)) {
    throw new TypeError('invalid model in selection')
  }
  if (row.effort !== undefined && (typeof row.effort !== 'string' || row.effort.length === 0)) {
    throw new TypeError('invalid reasoning effort in selection')
  }
  if (row.previousHarness !== undefined && (typeof row.previousHarness !== 'string' || !isHarness(row.previousHarness))) {
    throw new TypeError('invalid previousHarness in selection')
  }
  return {
    harness: row.harness,
    mode: row.mode,
    ...(row.model === undefined ? {} : { model: row.model }),
    ...(row.effort === undefined ? {} : { effort: row.effort }),
    ...(row.previousHarness === undefined ? {} : { previousHarness: row.previousHarness }),
  }
}

const codec = <T>(typeSymbol: string, parse: (value: unknown) => T) =>
  ({ mode: 'strict' as const, typeSymbol: `dsh-harness-together#${typeSymbol}`, create: () => ({ parse }) })

/**
 * Host HTTP routes the browser half reads and writes. Declared here, beside
 * the Remote descriptors, because both halves of the plugin share this module
 * and the client must not import the host route module.
 */
export const CONTROL_ROUTE_PREFIX = '/api/federated-harness'

/** Settings route the auto-approve panel loads and saves through. */
export const AUTO_APPROVE_SETTINGS_ROUTE = `${CONTROL_ROUTE_PREFIX}/auto-approve`

/** Default and upper limit for reviewer calls per approval, including the initial call. */
export const AUTO_APPROVE_ATTEMPTS = { default: 2, max: 5 } as const

/** Individual DSH registry entries for exact approval rules. */
export const APPROVAL_TOOL_CATALOG_ROUTE = `${AUTO_APPROVE_SETTINGS_ROUTE}/tools`

/** Review feed route the transcript rows poll. */
export const AUTO_APPROVE_REVIEWS_ROUTE = `${CONTROL_ROUTE_PREFIX}/auto-approve/reviews`

/** Shared Harness settings endpoint, distinct from reviewer model discovery. */
export const BRIDGE_SETTINGS_ROUTE = '/federated-harness/api/remote-bridge/settings'

/** Optional tools the user may share with external Harnesses. */
export const SHARED_TOOLS_CATALOG_ROUTE = '/federated-harness/api/shared-tools/catalog'

/** Unified plugin/MCP/official tools + system prompt sections catalog. */
export { SHARED_CAPABILITIES_CATALOG_ROUTE } from './plugin-bundles-contract.ts'

/** Read or toggle DSH `session-query-sqlite` full-text search for the active profile. */
export const SESSION_SEARCH_ROUTE = '/federated-harness/api/session-search'

/** Discovered DSH system-prompt sections and read-only collaboration prompt. */
export const PROMPT_SECTIONS_CATALOG_ROUTE = '/federated-harness/api/prompt-sections'

/** Opt-in cost control settings, unified spend summary, and prompt cache TTL stats. */
export const COST_CONTROL_ROUTE = `${CONTROL_ROUTE_PREFIX}/cost-control`

/** Default fallback USD -> CNY exchange rate when no custom/synced rate is configured. */
export const DEFAULT_USD_TO_CNY_RATE = 7.2

/** Per-session prompt cache countdown status for the opt-in composer dock reminder. */
export const CACHE_SESSION_STATUS_ROUTE = `${CONTROL_ROUTE_PREFIX}/cache-status`

/** Opt-in sidecar tool-call summary settings route. */
export const TOOL_SUMMARY_SETTINGS_ROUTE = `${CONTROL_ROUTE_PREFIX}/tool-summary/settings`

/** Per-session sidecar tool-call summary feed route (supports HTTP ETag / 304). */
export const TOOL_SUMMARY_ITEMS_ROUTE = `${CONTROL_ROUTE_PREFIX}/tool-summary/items`

/** Synthetic toolName stored in SQLite for thinking-block summaries. */
export const THINKING_SUMMARY_TOOL_NAME = '__thinking__'

/** Client-mountable descriptors for the model catalog namespace. */
export const MODEL_INVOCATIONS: readonly InvocationDescriptor[] = [{
  id: 'dsh-harness-together#federatedHarnessModels/models',
  service: REMOTE_NAMESPACE,
  namespace: REMOTE_NAMESPACE,
  method: 'models',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'harness', wire: 'harness', source: 'json', codec: codec('HarnessId', parseString) },
    { name: 'refresh', wire: 'refresh', source: 'json', codec: codec('ModelCatalogRefresh', value => value === 'if-stale' ? value : parseBoolean(value)) },
  ],
  result: codec('ModelsResult', parseModelsResult),
}, {
  id: 'dsh-harness-together#federatedHarnessModels/nativeQuota',
  service: REMOTE_NAMESPACE,
  namespace: REMOTE_NAMESPACE,
  method: 'nativeQuota',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'harness', wire: 'harness', source: 'json', codec: codec('HarnessId', parseString) },
  ],
  result: codec('NativeQuota', parseNativeQuota),
}, {
  id: 'dsh-harness-together#federatedHarnessModels/refreshOAuthQuota',
  service: REMOTE_NAMESPACE,
  namespace: REMOTE_NAMESPACE,
  method: 'refreshOAuthQuota',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'harness', wire: 'harness', source: 'json', codec: codec('HarnessId', parseString) },
  ],
  result: codec('NativeQuota', parseNativeQuota),
}, {
  id: 'dsh-harness-together#federatedHarnessModels/runtimeStatus',
  service: REMOTE_NAMESPACE,
  namespace: REMOTE_NAMESPACE,
  method: 'runtimeStatus',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'harness', wire: 'harness', source: 'json', codec: codec('HarnessId', parseString) },
    { name: 'probe', wire: 'probe', source: 'json', codec: codec('Boolean', parseBoolean) },
  ],
  result: codec('RuntimeStatus', parseRuntimeStatus),
}, {
  id: 'dsh-harness-together#federatedHarnessModels/memberActivity',
  service: REMOTE_NAMESPACE,
  namespace: REMOTE_NAMESPACE,
  method: 'memberActivity',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'sessionId', wire: 'sessionId', source: 'json', codec: codec('SessionId', parseString) },
    { name: 'turn', wire: 'turn', source: 'json', codec: codec('Turn', parseTraceTurn) },
    { name: 'step', wire: 'step', source: 'json', codec: codec('Step', parseTraceTurn) },
    { name: 'after', wire: 'after', source: 'json', codec: codec('Revision', parseTraceTurn) },
  ],
  result: codec('MemberActivity', (value): MemberActivitySnapshot | null => {
    if (value === null) return null
    if (typeof value !== 'object' || !('revision' in value) || !('rows' in value) || !Array.isArray(value.rows)) {
      throw new TypeError('Invalid member activity')
    }
    return { revision: parseTraceTurn(value.revision), rows: parseMemberActivityRows(value.rows) }
  }),
}, {
  id: 'dsh-harness-together#federatedHarnessModels/discoverCommands',
  service: REMOTE_NAMESPACE,
  namespace: REMOTE_NAMESPACE,
  method: 'discoverCommands',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'sessionId', wire: 'sessionId', source: 'json', codec: codec('SessionId', parseString) },
    { name: 'expected', wire: 'expected', source: 'json', codec: codec('HarnessId', parseString) },
  ],
  result: codec('CommandDiscovery', (value): CommandDiscovery | null => {
    if (value === null) return null
    if (typeof value !== 'object' || !('added' in value) || !('names' in value) || !Array.isArray(value.names)) {
      throw new TypeError('Invalid command directory')
    }
    return { added: parseBoolean(value.added), names: value.names.map(parseString) }
  }),
}, {
  id: 'dsh-harness-together#federatedHarnessModels/nativeSkills',
  service: REMOTE_NAMESPACE,
  namespace: REMOTE_NAMESPACE,
  method: 'nativeSkills',
  invocation: { kind: 'direct' },
  parameters: [{ name: 'sessionId', wire: 'sessionId', source: 'json', codec: codec('SessionId', parseString) }],
  result: codec('HarnessSkills', value => {
    if (!Array.isArray(value)) throw new TypeError('Invalid skill catalog')
    return value.map((row: unknown) => {
      if (!row || typeof row !== 'object' || !('name' in row) || !('description' in row)) throw new TypeError('Invalid skill')
      return { name: parseString(row.name), description: parseString(row.description) }
    })
  }),
}, {
  id: 'dsh-harness-together#federatedHarnessModels/instructionTraces',
  service: REMOTE_NAMESPACE,
  namespace: REMOTE_NAMESPACE,
  method: 'instructionTraces',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'sessionId', wire: 'sessionId', source: 'json', codec: codec('SessionId', parseString) },
    { name: 'turn', wire: 'turn', source: 'json', codec: codec('Turn', parseTraceTurn) },
  ],
  result: codec('InstructionTraces', parseInstructionTraces),
}, {
  id: 'dsh-harness-together#federatedHarnessModels/selectHarness',
  service: REMOTE_NAMESPACE,
  namespace: REMOTE_NAMESPACE,
  method: 'selectHarness',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'sessionId', wire: 'sessionId', source: 'json', codec: codec('SessionId', parseString) },
    { name: 'args', wire: 'args', source: 'json', codec: codec('HarnessArgs', parseString) },
  ],
  result: codec('HarnessSelection', parseHarnessSelection),
}, {
  id: 'dsh-harness-together#federatedHarnessModels/readNativeContext',
  service: REMOTE_NAMESPACE,
  namespace: REMOTE_NAMESPACE,
  method: 'readNativeContext',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'sessionId', wire: 'sessionId', source: 'json', codec: codec('SessionId', parseString) },
  ],
  result: codec('NativeContextView', value => nativeContextSchema.parse(value)),
}, {
  id: 'dsh-harness-together#federatedHarnessModels/readSelection',
  service: REMOTE_NAMESPACE,
  namespace: REMOTE_NAMESPACE,
  method: 'readSelection',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'sessionId', wire: 'sessionId', source: 'json', codec: codec('SessionId', parseString) },
  ],
  result: codec('OptionalHarnessSelection', value => value === null ? null : parseHarnessSelection(value)),
}]

/** Runtime executable settings can be edited only from the local Host's browser origin. */
export function isLocalRuntimeEditorHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

/** Marker set by the local Desktop renderer; authentication is still required on the Host. */
export const DESKTOP_RUNTIME_PATH_HEADER = 'x-dsh-together-desktop'

/** Active DSH UI locale forwarded by the client (`document.documentElement.lang`). */
export const CLIENT_LOCALE_HEADER = 'x-dsh-locale'

/** @param location - The renderer's URL. @returns Whether it is the official Desktop app renderer. */
export function isDesktopRuntimeEditor(location: Pick<Location, 'protocol' | 'hostname'>): boolean {
  return location.protocol === 'dsh-app:' && location.hostname === 'app'
}
