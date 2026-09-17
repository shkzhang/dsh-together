import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { ZodType } from 'zod'
import { z } from 'zod'
import type {
  FederatedSessionState,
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
}

/** Client-visible Harness choice and profile model catalog. */
export interface FederatedHarnessProjection {
  readonly selected: HarnessSelection
  readonly providers: readonly HarnessProviderInfo[]
  /** Answering product and model per assistant message identity. */
  readonly answers: Readonly<Record<string, FederatedAnswerRoute>>
}

type FederatedHarnessProjectionDefinition = Omit<
  ProjectionDefinition<'federatedHarness', FederatedHarnessProjection>,
  'wire'
> & {
  wire: NonNullable<ProjectionDefinition<'federatedHarness', FederatedHarnessProjection>['wire']>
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
  id: z.enum(['codex', 'claude', 'zcode']),
  name: z.string().min(1),
  transport: z.enum(['managed-cli', 'managed-sdk', 'attached-native-host']),
  capabilities: z.array(capabilitySchema),
  models: z.array(modelSchema),
  defaultModel: z.string().min(1).optional(),
}).strict()

const selectionSchema = z.object({
  harness: z.enum(['dsh', 'codex', 'claude', 'zcode']),
  mode: z.enum(['default', 'plan']),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  previousHarness: z.enum(['dsh', 'codex', 'claude', 'zcode']).optional(),
}).strict()

const projectionSchema = z.object({
  selected: selectionSchema,
  providers: z.array(providerSchema),
  answers: z.record(z.string(), z.object({
    harness: z.enum(['dsh', 'codex', 'claude', 'zcode']),
    model: z.string().min(1),
  }).strict()),
}).strict() as unknown as ZodType<FederatedHarnessProjection>

function parseArgs(raw: string | undefined): {
  harness: HarnessId
  mode: HarnessMode
  model?: string
  resetModel?: boolean
  effort?: string
  resetEffort?: boolean
} | undefined {
  const parts = (raw ?? '').trim().split(/\s+/u).filter(Boolean)
  const harness = parts[0]
  if (harness !== 'dsh' && harness !== 'codex' && harness !== 'claude' && harness !== 'zcode') return undefined
  const mode = parts[1] ?? 'default'
  if (mode !== 'default' && mode !== 'plan') return undefined
  const model = parts[2]
  const effort = parts[3]
  return {
    harness,
    mode,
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

/** Build and register the client-visible projection for one profile. */
export function installFederatedHarnessProjection(
  ctx: Context,
  defaults: Pick<FederatedSessionState, 'selected'>,
  providers: readonly HarnessProviderInfo[],
): void {
  const definition = createFederatedHarnessProjectionDefinition(defaults, providers)
  ctx.inject(['sessionProjections'], scope => {
    scope.sessionProjections.register(definition)
  })
}

/** Create the pure projection definition used by Host registration and replay tests. */
export function createFederatedHarnessProjectionDefinition(
  defaults: Pick<FederatedSessionState, 'selected'>,
  providers: readonly HarnessProviderInfo[],
): FederatedHarnessProjectionDefinition {
  const initialModel = defaults.selected.harness === 'dsh'
    ? undefined
    : defaults.selected.model ?? defaultExternalModel(defaults.selected.harness, providers)
  const initialSelected: HarnessSelection = {
    ...defaults.selected,
    ...(initialModel === undefined ? {} : { model: initialModel }),
  }
  const definition = {
    key: 'federatedHarness',
    stateVersion: 2,
    stateSchema: projectionSchema,
    init: () => ({ selected: initialSelected, providers, answers: {} }),
    apply: (state, event: SessionEvent) => {
      // Every answer records the product and model that produced it, so a
      // client can label a message with the route it actually ran on even
      // after the Session switches Harness.
      if (event.type === 'assistant/message') {
        const message = event.data.message
        const provider = message.source.provider
        const routed = provider.startsWith('federated/') ? provider.slice('federated/'.length) : undefined
        const harness: HarnessId = routed === 'codex' || routed === 'claude' || routed === 'zcode' ? routed : 'dsh'
        if (message.source.model === '') return state
        return {
          ...state,
          answers: {
            ...state.answers,
            [String(message.id)]: { harness, model: message.source.model },
          },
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
      const selected: HarnessSelection = {
        harness: parsed.harness,
        mode: parsed.mode,
        ...(selectedModel === undefined ? {} : { model: selectedModel }),
        ...(selectedEffort === undefined ? {} : { effort: selectedEffort }),
        previousHarness: state.selected.harness,
      }
      return sameSelection(state.selected, selected)
        ? state
        : { selected, providers: state.providers, answers: state.answers }
    },
    wire: { viewSchema: projectionSchema, view: state => state },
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
