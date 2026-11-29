import { EXTERNAL_HARNESS_IDS, HARNESS_IDS, isHarness } from './harness-ids.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionHeader, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { ZodType } from 'zod'
import { z } from 'zod'
import { memberSnapshotFromTask, TEAM_PROVIDER } from './team-settings.ts'
import { memberLaunchInput } from './team-launch-log.ts'
import type { FederatedSessionState } from './contracts.ts'
import type {
  HarnessId,
  HarnessMode,
  HarnessModelInfo,
  HarnessProviderInfo,
  HarnessReasoningEffort,
  HarnessSelection,
} from './contracts.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    federatedHarness: FederatedHarnessProjection
  }
  interface SessionProjectionStateMap {
    federatedHarness: FederatedHarnessProjection
  }
}

/** Answering product and model one assistant message recorded. */
export interface FederatedAnswerRoute {
  readonly harness: HarnessId
  readonly model: string
  readonly effort?: string
}

/** Client-visible Harness choice and profile model catalog. */
export interface FederatedHarnessProjection {
  readonly selected: HarnessSelection
  readonly providers: readonly HarnessProviderInfo[]
  /** Answering product and model per assistant message identity. */
  readonly answers: Readonly<Record<string, FederatedAnswerRoute>>
}

interface FederatedProjectionState extends FederatedHarnessProjection {
  readonly requestEffort?: { readonly provider: string; readonly model: string; readonly effort: string } | undefined
  readonly awaitingMember?: 'queued' | 'running' | undefined
  readonly routeCommitted?: true
}

type FederatedHarnessProjectionDefinition = Omit<
  ProjectionDefinition<'federatedHarness', FederatedProjectionState>,
  'wire'
> & {
  wire: NonNullable<ProjectionDefinition<'federatedHarness', FederatedProjectionState>['wire']>
}

const effortSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1).optional(),
}).strict() as unknown as ZodType<HarnessReasoningEffort>

const modelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1).optional(),
  resolvedModel: z.string().min(1).optional(),
  providerId: z.string().min(1).optional(),
  reasoningEfforts: z.array(effortSchema).optional(),
  defaultReasoningEffort: z.string().min(1).optional(),
}).strict()

const capabilitySchema = z.object({
  id: z.string().min(1),
  availability: z.enum(['native', 'bridged', 'conditional', 'unavailable']),
  detail: z.string(),
}).strict()

const providerSchema = z.object({
  id: z.enum(EXTERNAL_HARNESS_IDS),
  name: z.string().min(1),
  transport: z.enum(['managed-cli', 'managed-sdk', 'attached-native-host']),
  capabilities: z.array(capabilitySchema),
  models: z.array(modelSchema),
  defaultModel: z.string().min(1).optional(),
}).strict()

const selectionSchema = z.object({
  harness: z.enum(HARNESS_IDS),
  mode: z.enum(['default', 'plan']),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  previousHarness: z.enum(HARNESS_IDS).optional(),
}).strict()

const projectionObject = z.object({
  selected: selectionSchema,
  providers: z.array(providerSchema),
  answers: z.record(z.string(), z.object({
    harness: z.enum(HARNESS_IDS),
    model: z.string().min(1),
    effort: z.string().min(1).optional(),
  }).strict()),
}).strict()
const projectionSchema = projectionObject as ZodType<FederatedHarnessProjection>

/** Parse a `/harness` command argument string; also reused by the runtime's fork inheritance scan.
 * The mode is a closed vocabulary, so a command may omit it and name the model
 * directly (`codex gpt-5.3 max`); anything after the optional mode shifts one
 * slot. A missing mode means "keep the selection's mode", mirroring select(). */
export function parseArgs(raw: string | undefined): {
  harness: HarnessId
  mode?: HarnessMode
  model?: string
  resetModel?: boolean
  effort?: string
  resetEffort?: boolean
} | undefined {
  const parts = (raw ?? '').trim().split(/\s+/u).filter(Boolean)
  const harness = parts[0]
  if (!isHarness(harness)) return undefined
  const rest = parts.slice(1)
  const head = rest[0]
  const mode: HarnessMode | undefined = head === 'default' || head === 'plan' ? head : undefined
  if (mode !== undefined) rest.shift()
  const model = rest[0]
  const effort = rest[1]
  return {
    harness,
    ...(mode === undefined ? {} : { mode }),
    ...(model === '@native'
      ? { resetModel: true }
      : model === undefined ? {} : { model }),
    ...(effort === '@native'
      ? { resetEffort: true }
      : effort === undefined ? {} : { effort }),
  }
}

function defaultExternalModel(
  harness: Exclude<HarnessId, 'dsh'>,
  providers: readonly HarnessProviderInfo[],
): string | undefined {
  const provider = providers.find(candidate => candidate.id === harness)
  return provider?.defaultModel ?? provider?.models?.[0]?.id
}

function sameSelection(left: HarnessSelection, right: HarnessSelection): boolean {
  return left.harness === right.harness
    && left.mode === right.mode
    && left.model === right.model
    && left.effort === right.effort
}

/** A session seed: a fixed selection, or one resolved when a session begins.
 * Accepts either the state-shaped `{ selected }` document or a bare selection,
 * so profile config, tests, and live settings readers share one entry. */
export type ProjectionSeed =
  | HarnessSelection
  | Pick<FederatedSessionState, 'selected'>
  | (() => HarnessSelection | Pick<FederatedSessionState, 'selected'>)

/**
 * The routing selection a Session already committed, read from its own
 * sidecar while a projection initializes.
 *
 * A persisted selection is authoritative over observed answers. Without one,
 * replay can recover a route from the log before relying on the global seed.
 * @param header - Initializing Session's header, whose workspace keys the root.
 * @param inheritedEventCount - Unused; present to match `init`'s signature.
 * @returns The committed selection, or undefined when no readable sidecar exists.
 */
export type PersistedSelectionReader = (
  header: SessionHeader,
  inheritedEventCount: SessionLogOffset,
) => HarnessSelection | undefined

function resolveSeed(seed: ProjectionSeed): HarnessSelection {
  const value = typeof seed === 'function' ? seed() : seed
  if ('selected' in value) return value.selected
  return value
}

/** Build and register the client-visible projection for one profile. */
export function installFederatedHarnessProjection(
  ctx: Context,
  defaults: ProjectionSeed,
  providers: readonly HarnessProviderInfo[],
  persistedSelection?: PersistedSelectionReader,
): void {
  const definition = createFederatedHarnessProjectionDefinition(defaults, providers, persistedSelection)
  ctx.inject(['sessionProjections'], scope => {
    scope.sessionProjections.register(definition)
  })
}

/** Recover a route from a top-level answer when there is no committed selection.
 * @param source - Assistant message source recorded in the Session log.
 * @param mode - Current collaboration mode.
 * @returns The observed route, excluding configured-member answers.
 */
export function observedAnswerSelection(
  source: { readonly provider: string; readonly model: string },
  mode: HarnessMode,
): HarnessSelection | undefined {
  if (source.model === '' || source.provider.startsWith(`${TEAM_PROVIDER}:`)) return undefined
  if (!source.provider.startsWith('federated/')) return { harness: 'dsh', mode }
  const harness = EXTERNAL_HARNESS_IDS.find(id => source.provider === `federated/${id}`)
  return harness === undefined ? undefined : { harness, model: source.model, mode }
}

/** Create the pure projection definition used by Host registration and replay tests. */
export function createFederatedHarnessProjectionDefinition(
  defaults: ProjectionSeed,
  providers: readonly HarnessProviderInfo[],
  persistedSelection?: PersistedSelectionReader,
): FederatedHarnessProjectionDefinition {
  // Resolved inside init so a dynamic seed (the remembered last selection)
  // is read when the session's projection materializes, not when the profile
  // composes.
  const init = (header: SessionHeader, inheritedEventCount: SessionLogOffset): FederatedProjectionState => {
    const committed = persistedSelection?.(header, inheritedEventCount)
    const selected = committed ?? resolveSeed(defaults)
    const initialModel = selected.harness === 'dsh'
      ? undefined
      : selected.model ?? defaultExternalModel(selected.harness, providers)
    return {
      selected: { ...selected, ...(initialModel === undefined ? {} : { model: initialModel }) },
      providers,
      answers: {},
      ...(committed === undefined ? {} : { routeCommitted: true }),
    }
  }

  const definition = {
    key: 'federatedHarness',
    stateVersion: 7,
    stateSchema: projectionObject.extend({
      requestEffort: z.object({ provider: z.string(), model: z.string(), effort: z.string().min(1) }).optional(),
      awaitingMember: z.enum(['queued', 'running']).optional(),
      routeCommitted: z.literal(true).optional(),
    }) as ZodType<FederatedProjectionState>,
    init,
    apply: (state, event: SessionEvent) => {
      if (String(event.type) === 'subagent/descriptor') {
        return { ...state, awaitingMember: z.object({ provider: z.literal(TEAM_PROVIDER) }).safeParse(event.data).success ? 'queued' : undefined }
      }
      if (state.awaitingMember !== undefined) {
        if (event.type === 'turn/start') return { ...state, awaitingMember: 'running' }
        if (event.type === 'turn/end') return { ...state, awaitingMember: undefined }
        const input = memberLaunchInput(event, state.awaitingMember === 'queued')
        if (input !== undefined) {
          const first = input.content[0]
          const snapshot = first?.type === 'text' ? memberSnapshotFromTask(first.text) : undefined
          if (snapshot === undefined) return { ...state, awaitingMember: undefined }
          const { harness, model, effort } = snapshot.member
          return { ...state, awaitingMember: undefined, routeCommitted: true, selected: {
            harness, mode: 'default' as const,
            ...(harness === 'dsh' ? {} : { model, ...(effort === undefined ? {} : { effort }) }),
          } }
        }
      }
      // Every answer records the product and model that produced it, so a
      // client can label a message with the route it actually ran on even
      // after the Session switches Harness.
      if (event.type === 'request/header') {
        const { config } = event.data.header
        const effort = event.data.header.adapterDefaults?.reasoningEffort === true ? undefined : config.reasoningEffort
        return { ...state, requestEffort: effort === undefined ? undefined : {
          provider: config.provider, model: config.model, effort,
        } }
      }
      if (event.type === 'assistant/message') {
        const message = event.data.message
        if (message.source.model === '') return state
        const observed = observedAnswerSelection(message.source, state.selected.mode)
        const harness = observed?.harness
          ?? (message.source.provider.startsWith(`${TEAM_PROVIDER}:`) ? state.selected.harness : 'dsh')
        const replay = z.object({ schema: z.literal('dsh.federated.replay.v1'), effort: z.string().min(1) })
          .safeParse(message.source.replayState)
        const native = state.requestEffort
        const effort = harness === 'dsh'
          ? native?.provider === message.source.provider && native.model === message.source.model ? native.effort : undefined
          : replay.success ? replay.data.effort : undefined
        return {
          ...state,
          ...(state.routeCommitted || observed === undefined ? {} : { selected: observed }),
          answers: {
            ...state.answers,
            [String(message.id)]: { harness, model: message.source.model, ...(effort === undefined ? {} : { effort }) },
          },
        }
      }
      // The logged plan state is the mode authority the same way for every
      // Harness: a native /plan or plan-review exit lands here and the seat
      // follows it, exactly as the routing sidecar does.
      if (event.type === 'plan/mode') {
        const mode: HarnessMode = event.data.active ? 'plan' : 'default'
        if (state.selected.mode === mode) return state
        return {
          ...state,
          selected: { ...state.selected, mode },
        }
      }
      if (event.type !== 'command/run' || event.data.name !== 'harness') return state
      const parsed = parseArgs(event.data.args)
      if (parsed === undefined) return state
      const selectedModel = parsed.harness === 'dsh'
        ? undefined
        : parsed.resetModel
          ? undefined
          : parsed.model ?? (state.selected.harness === parsed.harness
            ? state.selected.model
            : defaultExternalModel(parsed.harness, state.providers))
      const selectedEffort = parsed.harness === 'dsh' || parsed.resetEffort
        ? undefined
        : parsed.effort ?? (state.selected.harness === parsed.harness ? state.selected.effort : undefined)
      // A command that named no mode keeps the selection's mode — the same
      // preservation the runtime's select() applies — so a mode-less model
      // pick never flips the seat to the default mode.
      const selectedMode = parsed.mode ?? state.selected.mode
      const selected: HarnessSelection = {
        harness: parsed.harness,
        mode: selectedMode,
        ...(selectedModel === undefined ? {} : { model: selectedModel }),
        ...(selectedEffort === undefined ? {} : { effort: selectedEffort }),
        previousHarness: state.selected.harness,
      }
      return state.routeCommitted && sameSelection(state.selected, selected)
        ? state
        : { ...state, selected, routeCommitted: true }
    },
    wire: { viewSchema: projectionSchema, view: ({ awaitingMember: _awaiting, routeCommitted: _committed, requestEffort: _requestEffort, ...view }) => view },
  } satisfies FederatedHarnessProjectionDefinition
  return definition
}

/** Return a provider's configured model rows, preserving profile order. */
export function normalizeModels(models: readonly HarnessModelInfo[] | undefined): readonly HarnessModelInfo[] {
  return (models ?? []).map(model => ({
    id: model.id,
    name: model.name,
    ...(model.description === undefined ? {} : { description: model.description }),
  }))
}
