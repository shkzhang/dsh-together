import type { NativeQuota } from './native-quota.ts'
import { isExternalHarness } from './harness-ids.ts'
/**
 * Host Remote namespace that resolves native Harness model catalogs for the
 * Web client on demand, so the selector never needs a Session-log round trip.
 * @module dsh-together/remote
 */

import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { HarnessCatalog } from './catalog.ts'
import { AcpProbeError, AcpRequestError } from './providers/acp-connection.ts'
import type { ExternalHarnessId, HarnessRuntimeDetails, HarnessSelection } from './contracts.ts'
import { MODEL_INVOCATIONS, REMOTE_NAMESPACE, type FederatedModelsResult, type FederatedRuntimeStatus, type ModelCatalogRefresh, type InstructionTrace } from './invocations.ts'
import type { FederatedHarnessRuntime } from './runtime.ts'
import type { MemberActivitySnapshot } from './team-activity.ts'

export { MODEL_INVOCATIONS as INVOCATIONS, REMOTE_NAMESPACE, type FederatedModelsResult }

/** Host manifest registered through `ctx.typert.register`. */
export const TYPERT_MANIFEST = {
  package: 'dsh-harness-together',
  face: 'host' as const,
  schemas: [],
  model: {
    services: [{
      key: REMOTE_NAMESPACE,
      exportName: 'FederatedHarnessCatalogService',
      description: 'Resolve each registered Harness model catalog and runtime diagnostics.',
      tags: [],
      members: [
        { kind: 'method' as const, name: 'discoverCommands', signature: 'discoverCommands(sessionId: string, expected: string): Promise<CommandDiscovery | null>' },
        { kind: 'method' as const, name: 'nativeSkills', signature: 'nativeSkills(sessionId: string): Promise<readonly HarnessSkill[]>' },
        { kind: 'method' as const, name: 'nativeQuota', signature: 'nativeQuota(harness: string): Promise<NativeQuota>' },
        { kind: 'method' as const, name: 'refreshOAuthQuota', signature: 'refreshOAuthQuota(harness: string): Promise<NativeQuota>' },
        { kind: 'method' as const, name: 'runtimeStatus', signature: 'runtimeStatus(harness: string, probe: boolean): Promise<FederatedRuntimeStatus>' },
        { kind: 'method' as const, name: 'instructionTraces', signature: 'instructionTraces(sessionId: string, turn: number): Promise<readonly InstructionTrace[]>' },
        { kind: 'method' as const, name: 'memberActivity', signature: 'memberActivity(sessionId: string, turn: number, step: number, after: number): MemberActivitySnapshot | null' },
        { kind: 'method' as const, name: 'models', signature: 'models(harness: string, refresh: ModelCatalogRefresh): Promise<FederatedModelsResult>' },
        { kind: 'method' as const, name: 'selectHarness', signature: 'selectHarness(sessionId: string, args: string): Promise<HarnessSelection>' },
        { kind: 'method' as const, name: 'readNativeContext', signature: 'readNativeContext(sessionId: string): Promise<NativeContextView>' },
        { kind: 'method' as const, name: 'readSelection', signature: 'readSelection(sessionId: string): Promise<HarnessSelection | null>' },
      ],
      types: [],
    }],
    events: [],
    objects: [],
  },
  invocations: MODEL_INVOCATIONS,
}

/** Profile settings and the path policy in effect at the time of inspection. */
export type LoadedHarnessPolicy = Pick<FederatedRuntimeStatus, 'profileEnabled' | 'enabledAtLoad' | 'profileModel' | 'cliInstallEnabled' | 'runtimePathEditable' | 'appliedRuntimePath'>

/** Expose the plugin's native model catalogs to the connected clients. */
export class FederatedHarnessCatalogService extends TypertRemoteService {
  /** @returns Aliases in the selected provider's order and whether the DSH registry changed. */
  discoverCommands(sessionId: string, expected: string) { return this.runtime.discoverCommands(sessionId, expected) }

  /** @returns Workspace skills from the current provider without launching a turn. */
  nativeSkills(sessionId: string) { return this.runtime.nativeSkills(sessionId) }

  /** @returns Local diagnostics for a single Session turn, independent of model history. */
  instructionTraces(sessionId: string, turn: number): Promise<readonly InstructionTrace[]> {
    return this.runtime.instructionTraces(sessionId, turn)
  }

  /** @returns Display-only activity for the live configured child step. */
  memberActivity(sessionId: string, turn: number, step: number, after: number): MemberActivitySnapshot | null {
    return this.runtime.memberActivity(sessionId, turn, step, after)
  }

  /** Silently update the session's Harness selection without emitting a /harness command row. */
  selectHarness(sessionId: string, args: string): Promise<HarnessSelection> {
    return this.runtime.selectByRemote(sessionId, args)
  }

  /** Read only the current live thread's validated observation. */
  readNativeContext(sessionId: string) { return this.runtime.readNativeContext(sessionId) }

  /** Read the session's authoritative Harness selection without activating a cold Agent. */
  readSelection(sessionId: string): Promise<HarnessSelection | null> {
    return this.runtime.readSelectionByRemote(sessionId)
  }

  /** @returns Quota from a registered adapter's existing native model probe. */
  async nativeQuota(harness: string): Promise<NativeQuota> {
    if (!isExternalHarness(harness)) return { status: 'unsupported' }
    const provider = this.runtime.provider(harness)
    return await provider?.readQuota?.() ?? { status: 'unsupported' }
  }

  /** Hover requests share the Host's opt-in, cooldown and account checks. */
  async refreshOAuthQuota(harness: string): Promise<NativeQuota> {
    if (isExternalHarness(harness)) await this.runtime.autoQuota.request(harness)
    return this.nativeQuota(harness)
  }

  private readonly runtimeProbes = new Map<ExternalHarnessId, { path: string | undefined; pending: Promise<HarnessRuntimeDetails> }>()
  /**
   * @param ctx - owning Cordis Context.
   * @param runtime - router that owns the registered Harness providers.
   * @param catalog - shared probe cache.
   * @param policy - policy applied when this plugin instance loaded.
   * @param discovery - Optional registration retry and publication of refreshed local availability.
   */
  constructor(
    ctx: Context,
    private readonly runtime: FederatedHarnessRuntime,
    private readonly catalog: HarnessCatalog,
    private readonly policy: Readonly<Record<ExternalHarnessId, LoadedHarnessPolicy>>,
    private readonly discovery?: {
      readonly runtimeKey?: (id: ExternalHarnessId) => string | undefined
      readonly retryRegistration: (id: ExternalHarnessId) => void
      readonly record: (id: ExternalHarnessId, available: boolean) => Promise<void>
    },
  ) {
    super(ctx, REMOTE_NAMESPACE)
  }

  /**
   * @param harness - Configured external Harness identifier.
   * @param probe - Recheck the local runtime and report its version when available.
   * @returns The loaded policy, registration and local runtime diagnostics.
   */
  async runtimeStatus(harness: string, probe: boolean): Promise<FederatedRuntimeStatus> {
    if (!isExternalHarness(harness)) {
      throw new Error('Unknown external Harness')
    }
    const policy = this.policy[harness]
    if (!policy.profileEnabled) return { ...policy, registered: false }
    if (probe && this.runtime.provider(harness) === undefined) this.discovery?.retryRegistration(harness)
    const provider = this.runtime.provider(harness)
    if (provider === undefined) {
      return { ...policy, registered: false, ...(policy.enabledAtLoad ? { runtime: { status: 'unavailable' } } : {}) }
    }
    const base = { ...policy, registered: true, transport: provider.info.transport }
    if (provider.inspectRuntime === undefined) return base
    if (!probe) return { ...base, runtime: await provider.inspectRuntime(false) }
    const runtimeKey = () => this.discovery?.runtimeKey?.(harness) ?? this.policy[harness].appliedRuntimePath
    const path = runtimeKey()
    let probeEntry = this.runtimeProbes.get(harness)
    if (probeEntry === undefined || probeEntry.path !== path) {
      const pending = provider.inspectRuntime(true).then(async details => {
        if (this.runtimeProbes.get(harness)?.pending === pending && runtimeKey() === path) {
          await this.discovery?.record(harness, details.status !== 'unavailable' && details.status !== 'probe-failed')
        }
        return details
      })
      probeEntry = { path, pending }
      this.runtimeProbes.set(harness, probeEntry)
    }
    try {
      return { ...base, runtime: await probeEntry.pending }
    } finally {
      if (this.runtimeProbes.get(harness) === probeEntry) this.runtimeProbes.delete(harness)
    }
  }

  /**
   * Resolve one Harness catalog, probing the product interface on a cold or
   * refreshed cache.
   * @param harness - External Harness configuration key.
   * @param refresh - Read cached rows, force a probe, or revalidate a restored snapshot.
   * @returns Model rows with their reasoning effort levels, or a failure message.
   */
  async models(harness: string, refresh: ModelCatalogRefresh): Promise<FederatedModelsResult> {
    if (!isExternalHarness(harness)) {
      return { ok: false, error: `federated-harness: unknown Harness ${JSON.stringify(harness)}` }
    }
    const provider = this.runtime.provider(harness)
    if (provider === undefined) {
      return { ok: false, error: `federated-harness: ${harness} is not enabled in this profile` }
    }
    const listModels = provider.listModels?.bind(provider)
    if (listModels === undefined) return { ok: true, models: [...(provider.info.models ?? [])], source: 'profile' }
    try {
      const entry = await this.runtime.withAccount(harness, () => this.catalog.models(
        harness,
        listModels,
        provider.info.models,
        { refresh },
      ))
      return {
        ok: true,
        models: entry.models,
        source: entry.source,
        fetchedAt: entry.fetchedAt,
        ...(entry.needsRefresh ? { needsRefresh: true } : {}),
      }
    } catch (error: unknown) {
      if (error instanceof AcpProbeError) return { ok: false, errorCode: error.errorCode, error: error.message }
      if (error instanceof AcpRequestError && error.authenticationRequired) {
        return { ok: false, errorCode: 'authentication-required', error: error.message }
      }
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
}
