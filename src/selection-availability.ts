/** Shared model menu policy; IDs are scoped to their Harness. */
import { isHarness, SETTINGS_OPT_IN_HARNESSES } from './harness-ids.ts'
import type { HarnessId } from './contracts.ts'

/** Explicit overrides, keyed first by Harness and then by its model ID. */
export type ModelAvailability = Readonly<Partial<Record<HarnessId, Readonly<Record<string, boolean>>>>>

/** Model and Harness choices confirmed by the settings API. */
export interface SelectionAvailability {
  readonly disabled?: Readonly<Record<string, boolean>>
  readonly modelAvailability?: ModelAvailability
  /** Host startup discovery; undefined when no detection has been published. */
  readonly detectedHarnesses?: readonly HarnessId[]
}

/** Return whether the Harness is offered for new selections. DSH is always present. */
export function harnessAvailable(settings: SelectionAvailability, id: HarnessId): boolean {
  if (id === 'dsh') return true
  const override = settings.disabled?.[id]
  if (override !== undefined) return !override
  if (settings.detectedHarnesses !== undefined) return settings.detectedHarnesses.includes(id)
  return !SETTINGS_OPT_IN_HARNESSES.some(candidate => candidate === id)
}

/** Return whether a model is offered for new selections. Missing overrides are enabled. */
export function modelAvailable(settings: SelectionAvailability, id: HarnessId, model: string): boolean {
  return settings.modelAvailability?.[id]?.[model] !== false
}

/** Validate a settings document or patch at its JSON boundary. */
export function parseModelAvailability(input: unknown): ModelAvailability | undefined {
  if (input === undefined) return undefined
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error('Invalid model availability')
  const result: Partial<Record<HarnessId, Record<string, boolean>>> = {}
  for (const [id, models] of Object.entries(input)) {
    if (!isHarness(id) || typeof models !== 'object' || models === null || Array.isArray(models)) throw new Error('Invalid Harness model availability')
    const entries: [string, boolean][] = []
    for (const [model, enabled] of Object.entries(models)) {
      if (model.trim() === '' || typeof enabled !== 'boolean') throw new Error('Invalid model availability entry')
      entries.push([model, enabled])
    }
    result[id] = Object.fromEntries(entries)
  }
  return result
}

/** Merge a partial edit without dropping model overrides for other rows or Harnesses. */
export function mergeModelAvailability(base: ModelAvailability | undefined, patch: ModelAvailability | undefined): ModelAvailability | undefined {
  if (patch === undefined) return base
  const result = { ...base }
  for (const [id, models] of Object.entries(patch)) {
    if (isHarness(id)) result[id] = { ...result[id], ...models }
  }
  return result
}
