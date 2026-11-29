/**
 * Native model catalogs and their cache: Codex app-server `model/list` and the
 * Claude Agent SDK `supportedModels()` payloads become DSH model rows with
 * per-model reasoning effort levels.
 * @module dsh-federated-harness/catalog
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { ModelCatalogRefresh } from './invocations.ts'
import { atomicWriteJson } from './state.ts'
import type { ExternalHarnessId, HarnessModelInfo, HarnessReasoningEffort } from './contracts.ts'

/** One resolved native catalog, either freshly probed or profile-configured. */
export interface HarnessCatalogEntry {
  readonly models: readonly HarnessModelInfo[]
  /** `native` marks rows read from the product interface; `profile` marks configured rows. */
  readonly source: 'native' | 'profile'
  readonly fetchedAt: string
  /** A disk entry eligible for this Host’s one background probe. */
  readonly needsRefresh?: true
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
 * @param modelOverrides - Optional modeled-to-gateway mappings passed to the SDK.
 * @returns Models in product order, with stable selectable IDs and visible gateway IDs for mapped entries.
 */
export function claudeModelsFromSupported(payload: unknown, modelOverrides?: Readonly<Record<string, string>>): readonly HarnessModelInfo[] {
  if (!Array.isArray(payload)) return []
  const gatewayModels = new Set(Object.values(modelOverrides ?? {}))
  const models: HarnessModelInfo[] = []
  for (const item of payload) {
    const entry = record(item)
    if (entry === undefined) continue
    const id = text(entry.value)
    if (id === undefined) continue
    const resolved = text(entry.resolvedModel)
    const displayName = text(entry.displayName) ?? id
    const mapped = resolved !== undefined && gatewayModels.has(resolved)
    const description = mapped ? (id === 'default' ? displayName : id !== resolved ? id : undefined) : text(entry.description)
    const efforts = entry.supportsEffort === true ? effortRows(entry.supportedEffortLevels) : []
    models.push({
      id,
      name: mapped ? resolved : displayName,
      ...(description === undefined ? {} : { description }),
      ...(resolved === undefined || resolved === id ? {} : { resolvedModel: resolved }),
      ...(efforts.length === 0 ? {} : { reasoningEfforts: efforts }),
    })
  }
  return models
}

const effortSchema = z.object({ id: z.string().min(1), name: z.string(), description: z.string().optional() })
  .transform(({ id, name, description }): HarnessReasoningEffort => ({ id, name, ...(description === undefined ? {} : { description }) }))
const modelSchema = z.object({
  id: z.string().min(1), name: z.string(), description: z.string().optional(), resolvedModel: z.string().optional(),
  providerId: z.string().optional(), contextWindow: z.number().positive().optional(),
  reasoningEfforts: z.array(effortSchema).optional(),
  reasoningModelAliases: z.array(z.object({ id: z.string().min(1), effort: z.string().min(1) })).optional(),
  defaultReasoningEffort: z.string().optional(),
}).transform((row): HarnessModelInfo => ({
  id: row.id,
  name: row.name,
  ...(row.description === undefined ? {} : { description: row.description }),
  ...(row.resolvedModel === undefined ? {} : { resolvedModel: row.resolvedModel }),
  ...(row.providerId === undefined ? {} : { providerId: row.providerId }),
  ...(row.contextWindow === undefined ? {} : { contextWindow: row.contextWindow }),
  ...(row.reasoningEfforts === undefined ? {} : { reasoningEfforts: row.reasoningEfforts }),
  ...(row.reasoningModelAliases === undefined ? {} : { reasoningModelAliases: row.reasoningModelAliases }),
  ...(row.defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort: row.defaultReasoningEffort }),
}))
const diskCatalog = z.object({ version: z.literal(1), fetchedAt: z.iso.datetime(), models: z.array(modelSchema) })

/** Keep the last successful native catalog per Harness and share concurrent probes. */
export class HarnessCatalog {
  private readonly entries = new Map<ExternalHarnessId, HarnessCatalogEntry>()
  private readonly restoring = new Map<ExternalHarnessId, Promise<void>>()
  private readonly restored = new Set<ExternalHarnessId>()
  private readonly inflight = new Map<ExternalHarnessId, { readonly pending: Promise<HarnessCatalogEntry>; readonly strict: boolean }>()
  /** Harnesses whose last probe failed and now serve the profile rows; the next read retries. */
  private readonly failed = new Set<ExternalHarnessId>()

  /**
   * @param cacheDirectory - Plugin-owned directory for native catalog snapshots; omitted for memory-only caching.
   * @param onCacheError - Reports a disk I/O failure without failing model discovery.
   */
  constructor(
    private readonly cacheDirectory?: string,
    private readonly onCacheError?: (error: unknown) => void,
  ) {}

  /** Return the in-memory entry without starting a probe or reading disk. */
  peek(harness: ExternalHarnessId): HarnessCatalogEntry | undefined {
    return this.entries.get(harness)
  }

  /**
   * @param harness - External Harness whose models are requested.
   * @param probe - Read the native model directory.
   * @param fallback - Profile rows used when an initial probe fails.
   * @param options - Read cached rows, refresh if restored from disk, or force a refresh.
   * @returns Available rows; only an explicit refresh surfaces probe failures over a cached list.
   */
  async models(
    harness: ExternalHarnessId,
    probe: () => Promise<readonly HarnessModelInfo[]>,
    fallback: readonly HarnessModelInfo[],
    options: { readonly refresh?: ModelCatalogRefresh } = {},
  ): Promise<HarnessCatalogEntry> {
    const file = this.cacheDirectory === undefined ? undefined : join(this.cacheDirectory, `${harness}.json`)
    if (file !== undefined) {
      let restoration = this.restoring.get(harness)
      if (restoration === undefined) {
        restoration = this.restore(harness, file)
        this.restoring.set(harness, restoration)
      }
      await restoration
    }
    const cached = this.entries.get(harness)
    const stale = this.restored.has(harness) || this.failed.has(harness)
    const mode = options.refresh ?? false
    if (cached !== undefined) {
      if (mode === false) return stale ? { ...cached, needsRefresh: true } : cached
      if (mode === 'if-stale' && !stale) return cached
    }
    const strict = mode === true || cached !== undefined
    let running = this.inflight.get(harness)
    // An explicit refresh reports its own failure instead of a lenient probe's silent fallback.
    if (running !== undefined && strict && !running.strict) {
      await running.pending.catch(() => undefined)
      running = this.inflight.get(harness)
    }
    const pending = running?.pending ?? this.probe(harness, file, probe, fallback, strict)
    if (running === undefined) this.inflight.set(harness, { pending, strict })
    try {
      return await pending
    } catch (error: unknown) {
      if (mode === 'if-stale' && cached !== undefined) return cached
      throw error
    } finally {
      if (this.inflight.get(harness)?.pending === pending) {
        this.inflight.delete(harness)
        this.restored.delete(harness)
      }
    }
  }

  private async restore(harness: ExternalHarnessId, file: string): Promise<void> {
    try {
      const data: unknown = JSON.parse(await readFile(file, 'utf8'))
      const parsed = diskCatalog.safeParse(data)
      if (!parsed.success || parsed.data.models.length === 0) return
      const { models, fetchedAt } = parsed.data
      this.entries.set(harness, { models, fetchedAt, source: 'native' })
      this.restored.add(harness)
    } catch (error: unknown) {
      // Missing and malformed snapshots are cache misses, not probe failures.
      if (!(error instanceof SyntaxError) && record(error)?.code !== 'ENOENT') this.onCacheError?.(error)
    }
  }

  private async probe(
    harness: ExternalHarnessId,
    file: string | undefined,
    probe: () => Promise<readonly HarnessModelInfo[]>,
    fallback: readonly HarnessModelInfo[],
    strict: boolean,
  ): Promise<HarnessCatalogEntry> {
    let models: readonly HarnessModelInfo[]
    try {
      models = await probe()
      // ZCode can use its own default without publishing a selectable model.
      if (models.length === 0 && harness !== 'zcode') throw new Error('native catalog is empty')
    } catch (error: unknown) {
      if (strict) throw error
      const entry: HarnessCatalogEntry = { models: fallback, source: 'profile', fetchedAt: new Date().toISOString() }
      this.entries.set(harness, entry)
      this.failed.add(harness)
      return entry
    }
    this.failed.delete(harness)
    const fetchedAt = new Date().toISOString()
    const entry: HarnessCatalogEntry = models.length === 0
      ? { models: fallback, source: 'profile', fetchedAt }
      : { models, source: 'native', fetchedAt }
    if (file !== undefined) {
      try {
        const snapshot = diskCatalog.parse({ version: 1, fetchedAt, models })
        await atomicWriteJson(file, snapshot)
      } catch (error: unknown) {
        this.onCacheError?.(error)
      }
    }
    this.entries.set(harness, entry)
    return entry
  }
}
