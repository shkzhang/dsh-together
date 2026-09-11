/**
 * Native model catalogs and their cache: Codex app-server `model/list` and the
 * Claude Agent SDK `supportedModels()` payloads become DSH model rows with
 * per-model reasoning effort levels.
 * @module dsh-federated-harness/catalog
 */

import type { ExternalHarnessId, HarnessModelInfo, HarnessReasoningEffort } from './contracts.ts'

/** One resolved native catalog, either freshly probed or profile-configured. */
export interface HarnessCatalogEntry {
  readonly models: readonly HarnessModelInfo[]
  /** `native` marks rows read from the product interface; `profile` marks configured rows. */
  readonly source: 'native' | 'profile'
  readonly fetchedAt: string
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Map one product effort id to its display row; product descriptions are preserved verbatim. */
function effortRows(value: unknown): readonly HarnessReasoningEffort[] {
  if (!Array.isArray(value)) return []
  const rows: HarnessReasoningEffort[] = []
  for (const item of value) {
    const id = text(item)
    if (id !== undefined) {
      rows.push({ id, name: id })
      continue
    }
    const entry = record(item)
    const nested = entry === undefined ? undefined : text(entry.reasoningEffort) ?? text(entry.id)
    if (entry === undefined || nested === undefined) continue
    const description = text(entry.description)
    rows.push({ id: nested, name: text(entry.name) ?? nested, ...(description === undefined ? {} : { description }) })
  }
  return rows
}

/**
 * Convert a Codex app-server `model/list` response into model rows.
 * @param payload - Parsed `model/list` result.
 * @returns Visible models in product order, each carrying its advertised efforts.
 */
export function codexModelsFromList(payload: unknown): readonly HarnessModelInfo[] {
  const data = record(payload)?.data
  if (!Array.isArray(data)) return []
  const models: HarnessModelInfo[] = []
  for (const item of data) {
    const entry = record(item)
    if (entry === undefined || entry.hidden === true) continue
    const id = text(entry.model) ?? text(entry.id)
    if (id === undefined) continue
    const name = text(entry.displayName) ?? id
    const description = text(entry.description)
    const efforts = effortRows(entry.supportedReasoningEfforts)
    const defaultEffort = text(entry.defaultReasoningEffort)
    models.push({
      id,
      name,
      ...(description === undefined ? {} : { description }),
      ...(efforts.length === 0 ? {} : { reasoningEfforts: efforts }),
      ...(defaultEffort === undefined ? {} : { defaultReasoningEffort: defaultEffort }),
    })
  }
  return models
}

/**
 * Convert a Claude Agent SDK `supportedModels()` response into model rows.
 * @param payload - Resolved `supportedModels()` array.
 * @returns Models in product order; `value` stays the selectable id and the
 * resolved wire model is appended to the description when it differs.
 */
export function claudeModelsFromSupported(payload: unknown): readonly HarnessModelInfo[] {
  if (!Array.isArray(payload)) return []
  const models: HarnessModelInfo[] = []
  for (const item of payload) {
    const entry = record(item)
    if (entry === undefined) continue
    const id = text(entry.value)
    if (id === undefined) continue
    const resolved = text(entry.resolvedModel)
    const description = text(entry.description)
    const efforts = entry.supportsEffort === true ? effortRows(entry.supportedEffortLevels) : []
    models.push({
      id,
      name: text(entry.displayName) ?? id,
      ...(description === undefined ? {} : { description }),
      ...(resolved === undefined || resolved === id ? {} : { resolvedModel: resolved }),
      ...(efforts.length === 0 ? {} : { reasoningEfforts: efforts }),
    })
  }
  return models
}

/** TTL cache that collapses concurrent probes for the same Harness. */
export class HarnessCatalog {
  private readonly entries = new Map<ExternalHarnessId, HarnessCatalogEntry>()
  private readonly inflight = new Map<ExternalHarnessId, Promise<HarnessCatalogEntry>>()

  constructor(private readonly ttlMs: number) {}

  /** Return the cached entry without starting a probe. */
  peek(harness: ExternalHarnessId): HarnessCatalogEntry | undefined {
    return this.entries.get(harness)
  }

  /**
   * Resolve one Harness catalog, probing the product when the cache is cold,
   * stale, or explicitly refreshed.
   * @param harness - External Harness whose models are requested.
   * @param probe - Native probe; its rejection falls back to profile rows.
   * @param fallback - Profile-configured rows used when the probe fails.
   * @param options - `refresh` forces a new probe and reports probe failures.
   * @returns The resolved catalog entry.
   */
  async models(
    harness: ExternalHarnessId,
    probe: () => Promise<readonly HarnessModelInfo[]>,
    fallback: readonly HarnessModelInfo[],
    options: { readonly refresh?: boolean } = {},
  ): Promise<HarnessCatalogEntry> {
    const cached = this.entries.get(harness)
    if (options.refresh !== true && cached !== undefined) {
      const age = Date.now() - Date.parse(cached.fetchedAt)
      if (Number.isFinite(age) && age >= 0 && age < this.ttlMs) return cached
    }
    const running = this.inflight.get(harness)
    if (running !== undefined) return running
    const pending = this.probe(harness, probe, fallback, options.refresh === true)
    this.inflight.set(harness, pending)
    try {
      return await pending
    } finally {
      if (this.inflight.get(harness) === pending) this.inflight.delete(harness)
    }
  }

  private async probe(
    harness: ExternalHarnessId,
    probe: () => Promise<readonly HarnessModelInfo[]>,
    fallback: readonly HarnessModelInfo[],
    strict: boolean,
  ): Promise<HarnessCatalogEntry> {
    try {
      const models = await probe()
      if (models.length === 0) throw new Error('native catalog is empty')
      const entry: HarnessCatalogEntry = {
        models,
        source: 'native',
        fetchedAt: new Date().toISOString(),
      }
      this.entries.set(harness, entry)
      return entry
    } catch (error: unknown) {
      if (strict) throw error
      const entry: HarnessCatalogEntry = {
        models: fallback,
        source: 'profile',
        fetchedAt: new Date().toISOString(),
      }
      this.entries.set(harness, entry)
      return entry
    }
  }
}
