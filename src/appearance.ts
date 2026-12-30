/** Persisted presentation choices shared by the settings page and conversation UI. */
import { z } from 'zod'
import { HARNESS_IDS } from './harness-ids.ts'

/** Layouts for the model information card and its settings previews. */
export const MODEL_INSIGHT_LAYOUTS = ['columns', 'scale', 'table'] as const

/** Row density styles for the model picker list. */
export const PICKER_STYLES = ['standard', 'compact'] as const

/** Optional fields let older settings documents retain the default appearance. */
export const appearanceSchema = z.object({
  showQuota: z.boolean().optional(),
  quotaStyle: z.enum(['sector', 'bar']).optional(),
  quotaPosition: z.enum(['footer', 'card']).optional(),
  // Keep the original preference key so upgrades preserve the user's opt-in.
  refreshOnQuotaHover: z.boolean().optional(),
  pickerLayout: z.enum(['stacked', 'sidebar']).optional(),
  pickerStyle: z.enum(PICKER_STYLES).optional(),
  showPickerSearch: z.boolean().optional(),
  showModelInsights: z.boolean().optional(),
  modelInsightLayout: z.enum(MODEL_INSIGHT_LAYOUTS).optional(),
  runAnimation: z.enum(['bounce', 'spin', 'breathe']).optional(),
  harnessOrder: z.array(z.enum(HARNESS_IDS)).max(HARNESS_IDS.length).refine(ids => new Set(ids).size === ids.length).optional(),
  modelOrder: z.partialRecord(z.enum(HARNESS_IDS), z.array(z.string().min(1)).refine(ids => new Set(ids).size === ids.length)).optional(),
}).strict()

/** Field-level appearance settings accepted by the settings route. */
export type AppearanceSettings = z.infer<typeof appearanceSchema>

/** Default appearance applied when a field has not been set. */
export const DEFAULT_APPEARANCE = {
  showQuota: true, quotaStyle: 'sector', quotaPosition: 'footer', refreshOnQuotaHover: false, pickerLayout: 'sidebar',
  pickerStyle: 'standard', showPickerSearch: true, runAnimation: 'breathe',
  showModelInsights: true, modelInsightLayout: 'columns',
} as const satisfies Required<Omit<AppearanceSettings, 'harnessOrder' | 'modelOrder'>>

/** @param settings - Saved overrides, if any. @returns All choices with defaults applied. */
export function resolveAppearance(settings?: AppearanceSettings) {
  return {
    showQuota: settings?.showQuota ?? DEFAULT_APPEARANCE.showQuota,
    quotaStyle: settings?.quotaStyle ?? DEFAULT_APPEARANCE.quotaStyle,
    quotaPosition: settings?.quotaPosition ?? DEFAULT_APPEARANCE.quotaPosition,
    refreshOnQuotaHover: settings?.refreshOnQuotaHover ?? DEFAULT_APPEARANCE.refreshOnQuotaHover,
    pickerLayout: settings?.pickerLayout ?? DEFAULT_APPEARANCE.pickerLayout,
    pickerStyle: settings?.pickerStyle ?? DEFAULT_APPEARANCE.pickerStyle,
    showPickerSearch: settings?.showPickerSearch ?? DEFAULT_APPEARANCE.showPickerSearch,
    showModelInsights: settings?.showModelInsights ?? DEFAULT_APPEARANCE.showModelInsights,
    modelInsightLayout: settings?.modelInsightLayout ?? DEFAULT_APPEARANCE.modelInsightLayout,
    runAnimation: settings?.runAnimation ?? DEFAULT_APPEARANCE.runAnimation,
  }
}

/** @param settings - Stored display order. @returns Every known Harness, appending newly available IDs in the default order. */
export function resolveHarnessOrder(settings?: AppearanceSettings): readonly typeof HARNESS_IDS[number][] {
  const stored = settings?.harnessOrder ?? []
  return [...stored, ...HARNESS_IDS.filter(id => !stored.includes(id))]
}

/**
 * @param current Previously confirmed or queued appearance fields.
 * @param patch Newly edited fields, with each Harness order replacing only its own list.
 * @returns The merged appearance, if either input exists.
 */
export function mergeAppearance(current?: AppearanceSettings, patch?: AppearanceSettings): AppearanceSettings | undefined {
  if (current === undefined || patch === undefined) return current ?? patch
  const modelOrder = patch.modelOrder === undefined || current.modelOrder === undefined
    ? patch.modelOrder ?? current.modelOrder : { ...current.modelOrder, ...patch.modelOrder }
  return { ...current, ...patch, ...(modelOrder === undefined ? {} : { modelOrder }) }
}

/**
 * @param models Models in catalog order.
 * @param stored Saved model IDs for this Harness.
 * @returns Models in saved order, followed by unranked models in catalog order.
 */
export function resolveModelOrder<T extends { readonly id: string }>(models: readonly T[], stored?: readonly string[]): readonly T[] {
  if (!stored?.length) return models
  const rank = new Map(stored.map((id, index) => [id, index]))
  return [...models].sort((a, b) => (rank.get(a.id) ?? stored.length) - (rank.get(b.id) ?? stored.length))
}
