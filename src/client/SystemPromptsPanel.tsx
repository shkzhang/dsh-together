/**
 * Tiered system-prompt settings panel:
 * 1. Collaboration prompt (built-in, read-only).
 * 2. DSH prompt sections (discovered generically from DSH, resolved via
 *    Engine Baseline -> Shared Opt-in -> Per-Harness Override).
 * 3. Custom prompts (Shared custom + Per-Harness custom with optional opt-out).
 *
 * Offers both a Scope view (responsive scope grid + 3 tier cards) and a
 * Batch Matrix view for rapid cross-Harness configuration.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { HarnessId } from '../contracts.ts'
import { PROMPT_SECTIONS_CATALOG_ROUTE } from '../invocations.ts'
import {
  COLLABORATION_SYSTEM_PROMPT,
  PROMPT_HARNESSES,
  classifyDshSectionCategory,
  nextDshSectionOverride,
  referencedDshSectionNames,
  resolveDshSectionState,
  type DshPromptCatalog,
  type DshPromptSectionInfo,
  type DshPromptSelections,
  type DshPromptSelectionsPatch,
  type DshSectionCategory,
  type DshSectionOrigin,
  type DshSectionOverridePatch,
  type PromptAppend,
} from '../system-prompts.ts'
import { harnessIcon, settingsMarkIcon } from './icons.ts'
import { Mark } from './Mark.tsx'
import type { HarnessSettingsModel } from './settingsState.ts'
import rowsCss from './SettingsRows.module.css'
import css from './SystemPromptsPanel.module.css'

/** One editor scope: the shared layer, or one Harness's configuration. */
export type Scope = 'shared' | HarnessId
type ViewMode = 'scope' | 'matrix'
type CategoryFilter = 'all' | DshSectionCategory
type StateFilter = 'all' | 'enabled' | 'overridden'

export interface CatalogRow extends DshPromptSectionInfo {
  readonly offline?: boolean
}

export const SCOPES: readonly Scope[] = ['shared', ...PROMPT_HARNESSES]
const EXTERNAL_HARNESSES: readonly HarnessId[] = PROMPT_HARNESSES.filter(h => h !== 'dsh')
const CATEGORIES: readonly CategoryFilter[] = ['all', 'core', 'tool', 'mcp', 'plugin']
export const SCOPE_CONTROL_ID = 'federated-prompt-scope'

const SHORT_HARNESS_LABEL: Readonly<Record<HarnessId, string>> = {
  dsh: 'DSH',
  codex: 'Codex',
  claude: 'Claude',
  zcode: 'ZCode',
  copilot: 'Copilot',
  opencode: 'OpenCode',
  antigravity: 'AGY',
  cursor: 'Cursor',
  grok: 'Grok',
  kimi: 'Kimi',
}

interface Props extends PropsLocale<'federatedHarness'> {
  readonly model: HarnessSettingsModel
}

export function formatChars(t: Props['t'], count: number): string {
  const formatted = count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count)
  return t('prompts.dsh.chars').replace('{count}', () => formatted)
}

function originTone(origin: DshSectionOrigin): 'brand' | 'warn' | 'muted' | undefined {
  if (origin === 'override-on' || origin === 'shared') return 'brand'
  if (origin === 'override-off') return 'warn'
  if (origin === 'default-off') return 'muted'
  return undefined
}

function useDshPromptCatalog(active: boolean) {
  const [catalog, setCatalog] = useState<DshPromptCatalog>({
    source: 'unavailable',
    sections: [],
    collaborationPrompt: COLLABORATION_SYSTEM_PROMPT,
  })
  const [loading, setLoading] = useState(false)
  const controllerRef = useRef<AbortController | undefined>(undefined)

  const refresh = useCallback(async () => {
    if (typeof fetch !== 'function') return
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setLoading(true)
    try {
      const response = await fetch(PROMPT_SECTIONS_CATALOG_ROUTE, { signal: controller.signal })
      if (!response.ok) return
      const body = await response.json() as Partial<DshPromptCatalog>
      if (controller.signal.aborted) return
      if (Array.isArray(body.sections)) {
        setCatalog({
          source: body.source ?? 'unavailable',
          sections: body.sections,
          ...(body.agentId === undefined ? {} : { agentId: body.agentId }),
          ...(body.updatedAt === undefined ? {} : { updatedAt: body.updatedAt }),
          collaborationPrompt: typeof body.collaborationPrompt === 'string' && body.collaborationPrompt.trim() !== ''
            ? body.collaborationPrompt
            : COLLABORATION_SYSTEM_PROMPT,
        })
      }
    } catch {
      // Catalog fetch is best-effort; stored settings remain editable offline.
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    void refresh()
    return () => { controllerRef.current?.abort() }
  }, [active, refresh])

  return { catalog, loading, refresh }
}

/** Merge live/cached DSH sections with any offline section names referenced in settings. */
export function mergeCatalogRows(
  sections: readonly DshPromptSectionInfo[],
  selections: DshPromptSelections | undefined,
): readonly CatalogRow[] {
  const byName = new Set(sections.map(item => item.name))
  const rows: CatalogRow[] = [...sections]
  for (const name of referencedDshSectionNames(selections)) {
    if (byName.has(name)) continue
    rows.push({
      name,
      text: '',
      chars: 0,
      category: classifyDshSectionCategory(name),
      index: rows.length,
      offline: true,
    })
  }
  return rows
}

/** Count non-default customizations on one scope for the scope tile badge. */
export function scopeBadgeCount(
  scope: Scope,
  model: HarnessSettingsModel,
): number {
  const selections = model.settings.dshPromptSections
  if (scope === 'shared') {
    const sharedDsh = Object.values(selections?.shared ?? {}).filter(Boolean).length
    const hasCustom = model.settings.systemPromptAppend?.enabled !== false
      && (model.settings.systemPromptAppend?.text ?? '').trim() !== ''
    return sharedDsh + (hasCustom ? 1 : 0)
  }
  const overrides = Object.keys(selections?.harnesses?.[scope] ?? {}).length
  const own = model.settings.harnessSystemPrompts?.[scope]
  const hasOwnCustom = own?.enabled !== false && (own?.text ?? '').trim() !== ''
  const skipsShared = own?.inheritShared === false
  return overrides + (hasOwnCustom ? 1 : 0) + (skipsShared ? 1 : 0)
}

interface CustomPromptCardProps extends Props {
  readonly scope: Scope
  readonly value: PromptAppend
  readonly catalogRows: readonly CatalogRow[]
}

export function CustomPromptCard({ t, model, scope, value, catalogRows }: CustomPromptCardProps) {
  const id = useId()
  const shared = scope === 'shared'
  const text = value.text ?? ''
  const [draft, setDraft] = useState(text)
  const [showPreview, setShowPreview] = useState(false)
  const typed = useRef(new Set<string>())
  const draftRef = useRef(draft)
  draftRef.current = draft
  const disabled = model.loading || model.error === 'load'

  useEffect(() => {
    if (typed.current.has(text)) {
      if (text === draftRef.current) typed.current.clear()
      return
    }
    typed.current.clear()
    setDraft(text)
  }, [text])

  const edit = (next: string): void => {
    typed.current.add(next)
    setDraft(next)
  }

  const persist = (patch: PromptAppend, soon: boolean): void => {
    const body = shared ? { systemPromptAppend: patch } : { harnessSystemPrompts: { [scope]: patch } }
    if (soon) model.saveSoon(body)
    else model.save(body)
  }

  const title = shared
    ? t('prompts.custom.sharedTitle')
    : t('prompts.custom.harnessTitle').replace('{name}', () => t(`harness.${scope}`))
  const desc = shared ? t('prompts.custom.sharedDesc') : t('prompts.custom.harnessDesc')

  const sharedAppend = model.settings.systemPromptAppend
  const sharedCustomText = sharedAppend?.enabled === false ? '' : (sharedAppend?.text ?? '').trim()
  const inheritShared = value.inheritShared !== false

  const activeSectionNames = useMemo(() => {
    if (shared) return []
    return catalogRows
      .filter(row => resolveDshSectionState(model.settings.dshPromptSections, scope, row.name).enabled)
      .map(row => row.name)
  }, [catalogRows, model.settings.dshPromptSections, scope, shared])

  return (
    <section className={css.card} aria-label={title}>
      <div className={css.cardHeader}>
        <div className={css.cardHeading}>
          <div className={css.cardTitleRow}>
            <span className={css.cardTitle}>{title}</span>
          </div>
          <p className={css.cardDesc}>{desc}</p>
        </div>
        <div className={css.cardHeaderActions}>
          <Switch
            checked={value.enabled !== false}
            disabled={disabled}
            label={`${t('manage.systemPrompt.enabled')} · ${title}`}
            onChange={enabled => { persist({ enabled }, false) }}
          />
        </div>
      </div>

      {!shared && (
        <div className={css.inheritRow}>
          <div className={rowsCss.rowText}>
            <span className={rowsCss.rowTitle}>{t('prompts.custom.inheritShared')}</span>
            <p className={rowsCss.rowDesc}>
              {sharedCustomText !== ''
                ? t('prompts.custom.inheritActive').replace('{count}', () => String(sharedCustomText.length))
                : t('prompts.custom.inheritEmpty')}
            </p>
          </div>
          <Switch
            checked={inheritShared}
            disabled={disabled}
            label={`${t('prompts.custom.inheritShared')} · ${t(`harness.${scope}`)}`}
            onChange={next => { persist({ inheritShared: next }, false) }}
          />
        </div>
      )}

      <div className={rowsCss.field}>
        <textarea
          id={id}
          className={rowsCss.textarea}
          rows={shared ? 5 : 4}
          aria-label={title}
          value={draft}
          disabled={disabled}
          placeholder={shared ? t('manage.systemPrompt.placeholder') : t('prompts.harnessPlaceholder')}
          onChange={event => {
            const next = event.target.value
            edit(next)
            persist({ text: next }, true)
          }}
          onBlur={() => { model.flush() }}
        />
      </div>

      <div className={rowsCss.actions}>
        <button
          type="button"
          className={rowsCss.textButton}
          disabled={disabled || draft === ''}
          onClick={() => { edit(''); persist({ text: '' }, false) }}
        >
          {t('prompts.clear')}
        </button>
        {!shared && (
          <button
            type="button"
            className={rowsCss.textButton}
            onClick={() => { setShowPreview(prev => !prev) }}
          >
            {showPreview ? t('prompts.preview.hide') : t('prompts.preview.show')}
          </button>
        )}
      </div>

      {!shared && showPreview && (
        <div className={css.assemblyList}>
          <div className={css.assemblyStep}>
            <span>{t('prompts.preview.stepCollab')}</span>
            <span className={css.pill} data-tone="brand">{t('prompts.preview.active')}</span>
          </div>
          <div className={css.assemblyStep}>
            <div>
              <div>
                {(scope === 'dsh'
                  ? t('prompts.preview.stepDshNative')
                    .replace('{count}', () => String(activeSectionNames.length))
                    .replace('{total}', () => String(catalogRows.length))
                  : t('prompts.preview.stepDsh').replace('{count}', () => String(activeSectionNames.length)))}
              </div>
              {activeSectionNames.length > 0 && (
                <div className={css.assemblyStepNames}>{activeSectionNames.join(', ')}</div>
              )}
            </div>
            <span className={css.pill} data-tone={activeSectionNames.length > 0 ? 'brand' : 'muted'}>
              {activeSectionNames.length > 0 ? t('prompts.preview.active') : t('prompts.preview.skipped')}
            </span>
          </div>
          <div className={css.assemblyStep}>
            <span>{t('prompts.preview.stepSharedCustom')}</span>
            <span className={css.pill} data-tone={inheritShared && sharedCustomText !== '' ? 'brand' : 'muted'}>
              {inheritShared && sharedCustomText !== '' ? t('prompts.preview.active') : t('prompts.preview.skipped')}
            </span>
          </div>
          <div className={css.assemblyStep}>
            <span>{t('prompts.preview.stepOwnCustom')}</span>
            <span className={css.pill} data-tone={value.enabled !== false && draft.trim() !== '' ? 'brand' : 'muted'}>
              {value.enabled !== false && draft.trim() !== '' ? t('prompts.preview.active') : t('prompts.preview.skipped')}
            </span>
          </div>
        </div>
      )}
    </section>
  )
}

interface DshSectionsCardProps extends Props {
  readonly scope: Scope
  readonly rows: readonly CatalogRow[]
  readonly loading: boolean
  readonly onRefresh: () => void
}

function DshSectionsCard({ t, model, scope, rows, loading, onRefresh }: DshSectionsCardProps) {
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<CategoryFilter>('all')
  const [stateFilter, setStateFilter] = useState<StateFilter>('all')
  const [expanded, setExpanded] = useState<string | undefined>(undefined)

  const selections = model.settings.dshPromptSections
  const disabled = model.loading || model.error === 'load'
  const shared = scope === 'shared'

  const categoryCounts = useMemo(() => {
    const counts: Record<CategoryFilter, number> = { all: rows.length, core: 0, tool: 0, mcp: 0, plugin: 0 }
    for (const row of rows) counts[row.category] += 1
    return counts
  }, [rows])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return rows.filter(row => {
      if (category !== 'all' && row.category !== category) return false
      if (needle !== '' && !row.name.toLowerCase().includes(needle) && !(row.text + (row.externalText ?? '')).toLowerCase().includes(needle)) {
        return false
      }
      if (stateFilter === 'all') return true
      if (shared) {
        const on = selections?.shared?.[row.name] === true
        return stateFilter === 'enabled' ? on : false
      }
      const state = resolveDshSectionState(selections, scope, row.name)
      if (stateFilter === 'enabled') return state.enabled
      return state.override !== undefined
    })
  }, [category, query, rows, scope, selections, shared, stateFilter])

  const summary = useMemo(() => {
    if (shared) {
      const enabled = rows.filter(row => selections?.shared?.[row.name] === true).length
      return { enabled, overridden: 0 }
    }
    let enabled = 0
    let overridden = 0
    for (const row of rows) {
      const st = resolveDshSectionState(selections, scope, row.name)
      if (st.enabled) enabled += 1
      if (st.override !== undefined) overridden += 1
    }
    return { enabled, overridden }
  }, [rows, scope, selections, shared])

  const saveDshPatch = (patch: DshPromptSelectionsPatch): void => {
    model.save({ dshPromptSections: patch })
  }

  const toggleRow = (sectionName: string, nextChecked: boolean): void => {
    if (shared) {
      saveDshPatch({ shared: { [sectionName]: nextChecked } })
      return
    }
    const override = nextDshSectionOverride(selections, scope, sectionName, nextChecked)
    saveDshPatch({ harnesses: { [scope]: { [sectionName]: override } } })
  }

  const resetRow = (sectionName: string): void => {
    if (shared) return
    saveDshPatch({ harnesses: { [scope]: { [sectionName]: 'inherit' } } })
  }

  const setFilteredState = (targetEnabled: boolean): void => {
    if (filtered.length === 0) return
    if (shared) {
      const nextShared: Record<string, boolean> = {}
      for (const row of filtered) if (!row.alwaysShared) nextShared[row.name] = targetEnabled
      if (Object.keys(nextShared).length) saveDshPatch({ shared: nextShared })
      return
    }
    const nextMap: Record<string, DshSectionOverridePatch> = {}
    for (const row of filtered) {
      if (row.alwaysShared) continue
      nextMap[row.name] = nextDshSectionOverride(selections, scope, row.name, targetEnabled)
    }
    if (Object.keys(nextMap).length) saveDshPatch({ harnesses: { [scope]: nextMap } })
  }

  const resetScopeOverrides = (): void => {
    if (shared) return
    const currentOverrides = selections?.harnesses?.[scope]
    if (currentOverrides === undefined) return
    const nextMap: Record<string, DshSectionOverridePatch> = {}
    for (const name of Object.keys(currentOverrides)) nextMap[name] = 'inherit'
    if (Object.keys(nextMap).length > 0) saveDshPatch({ harnesses: { [scope]: nextMap } })
  }

  const desc = shared
    ? t('prompts.dsh.descShared')
    : scope === 'dsh' ? t('prompts.dsh.descDsh') : t('prompts.dsh.descExternal')

  const summaryLabel = (shared ? t('prompts.dsh.summaryShared') : t('prompts.dsh.summaryHarness'))
    .replace('{enabled}', () => String(summary.enabled))
    .replace('{total}', () => String(rows.length))

  return (
    <section className={css.card} aria-label={t('prompts.dsh.title')}>
      <div className={css.cardHeader}>
        <div className={css.cardHeading}>
          <div className={css.cardTitleRow}>
            <span className={css.cardTitle}>{t('prompts.dsh.title')}</span>
            <span className={css.pill} data-tone={summary.enabled > 0 ? 'brand' : 'muted'}>{summaryLabel}</span>
            {summary.overridden > 0 && (
              <span className={css.pill} data-tone="warn">
                {t('prompts.dsh.overrideCount').replace('{count}', () => String(summary.overridden))}
              </span>
            )}
          </div>
          <p className={css.cardDesc}>{desc}</p>
        </div>
        <div className={css.cardHeaderActions}>
          <button type="button" className={rowsCss.textButton} disabled={loading} onClick={onRefresh}>
            {t('prompts.dsh.refresh')}
          </button>
        </div>
      </div>

      {rows.length > 0 && (
        <div className={css.filterBar}>
          <input
            type="search"
            className={`${rowsCss.plate} ${rowsCss.search}`}
            value={query}
            placeholder={t('prompts.dsh.searchPlaceholder')}
            aria-label={t('prompts.dsh.searchPlaceholder')}
            onChange={event => { setQuery(event.target.value) }}
          />
          <div className={css.filterRow}>
            <div className={css.chipGroup}>
              {CATEGORIES.filter(cat => cat === 'all' || categoryCounts[cat] > 0).map(cat => (
                <button
                  key={cat}
                  type="button"
                  className={css.filterChip}
                  aria-pressed={category === cat}
                  onClick={() => { setCategory(cat) }}
                >
                  {t(`prompts.dsh.cat.${cat}`)} ({categoryCounts[cat]})
                </button>
              ))}
            </div>
            <div className={css.chipGroup}>
              {(['all', 'enabled', ...(shared ? [] : ['overridden'] as const)] as const).map(st => (
                <button
                  key={st}
                  type="button"
                  className={css.filterChip}
                  aria-pressed={stateFilter === st}
                  onClick={() => { setStateFilter(st) }}
                >
                  {t(`prompts.dsh.filter.${st}`)}
                </button>
              ))}
            </div>
          </div>
          <div className={css.bulkBar}>
            <button
              type="button"
              className={rowsCss.textButton}
              disabled={disabled || filtered.length === 0}
              onClick={() => { setFilteredState(true) }}
            >
              {t('prompts.dsh.selectFiltered')}
            </button>
            <button
              type="button"
              className={rowsCss.textButton}
              disabled={disabled || filtered.length === 0}
              onClick={() => { setFilteredState(false) }}
            >
              {shared ? t('prompts.dsh.clearFiltered') : t('prompts.dsh.disableFiltered')}
            </button>
            {!shared && (
              <button
                type="button"
                className={rowsCss.textButton}
                disabled={disabled || summary.overridden === 0}
                onClick={resetScopeOverrides}
              >
                {t('prompts.dsh.resetScope')}
              </button>
            )}
          </div>
        </div>
      )}

      {loading && rows.length === 0 ? (
        <p className={rowsCss.notice}>{t('prompts.dsh.loading')}</p>
      ) : rows.length === 0 ? (
        <p className={rowsCss.notice}>{t('prompts.dsh.empty')}</p>
      ) : filtered.length === 0 ? (
        <p className={rowsCss.notice}>{t('prompts.dsh.noMatch')}</p>
      ) : (
        <div className={css.sectionList}>
          {filtered.map(row => {
            const preview = scope === 'dsh' ? row.text : row.externalText ?? row.text
            const checked = shared
              ? selections?.shared?.[row.name] === true
              : resolveDshSectionState(selections, scope, row.name).enabled
            const state = shared ? undefined : resolveDshSectionState(selections, scope, row.name)
            const isOpen = expanded === row.name
            const originLabel = shared
              ? (checked ? t('prompts.dsh.origin.sharedOn') : t('prompts.dsh.origin.sharedOff'))
              : t(`prompts.dsh.origin.${state!.origin}`)
            const tone = shared
              ? (checked ? 'brand' : 'muted')
              : originTone(state!.origin)

            return (
              <div key={row.name} className={css.sectionItem}>
                <div className={css.sectionRow}>
                  <div className={css.sectionMain}>
                    <span className={css.sectionName}>{row.name}</span>
                    <span className={css.pill} data-tone={tone}>{row.alwaysShared ? t('prompts.dsh.managed') : originLabel}</span>
                    {row.offline ? (
                      <span className={css.pill} data-tone="warn">{t('prompts.dsh.offline')}</span>
                    ) : (
                      <span className={css.sectionChars}>
                        {preview.length > 0 ? formatChars(t, preview.length) : t('prompts.dsh.emptyContent')}
                      </span>
                    )}
                  </div>
                  <div className={css.sectionControls}>
                    {!row.offline && preview.length > 0 && (
                      <button
                        type="button"
                        className={rowsCss.textButton}
                        onClick={() => { setExpanded(isOpen ? undefined : row.name) }}
                      >
                        {isOpen ? t('prompts.dsh.previewHide') : t('prompts.dsh.previewShow')}
                      </button>
                    )}
                    {!shared && state?.override !== undefined && (
                      <button
                        type="button"
                        className={rowsCss.textButton}
                        disabled={disabled}
                        onClick={() => { resetRow(row.name) }}
                      >
                        {t('prompts.dsh.resetItem')}
                      </button>
                    )}
                    <Switch
                      checked={checked}
                      disabled={disabled || row.alwaysShared === true}
                      label={`${shared ? t('prompts.scope.shared') : t(`harness.${scope}`)} · ${row.name}`}
                      onChange={next => { toggleRow(row.name, next) }}
                    />
                  </div>
                </div>
                {isOpen && <pre className={css.readonlyPre}>{preview}</pre>}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

interface BatchMatrixViewProps extends Props {
  readonly rows: readonly CatalogRow[]
  readonly loading: boolean
  readonly onRefresh: () => void
}

export function BatchMatrixView({ t, model, rows, loading, onRefresh }: BatchMatrixViewProps) {
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<CategoryFilter>('all')
  const [copySource, setCopySource] = useState<HarnessId>('codex')

  const selections = model.settings.dshPromptSections
  const disabled = model.loading || model.error === 'load'

  const categoryCounts = useMemo(() => {
    const counts: Record<CategoryFilter, number> = { all: rows.length, core: 0, tool: 0, mcp: 0, plugin: 0 }
    for (const row of rows) counts[row.category] += 1
    return counts
  }, [rows])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return rows.filter(row => {
      if (category !== 'all' && row.category !== category) return false
      if (needle !== '' && !row.name.toLowerCase().includes(needle) && !(row.text + (row.externalText ?? '')).toLowerCase().includes(needle)) {
        return false
      }
      return true
    })
  }, [category, query, rows])

  const saveDshPatch = (patch: DshPromptSelectionsPatch): void => {
    model.save({ dshPromptSections: patch })
  }

  const clearFilteredShared = (): void => {
    const nextShared: Record<string, boolean> = {}
    for (const row of filtered) if (!row.alwaysShared) nextShared[row.name] = false
    if (Object.keys(nextShared).length > 0) saveDshPatch({ shared: nextShared })
  }

  const resetAllOverrides = (): void => {
    const harnesses: Partial<Record<HarnessId, Record<string, DshSectionOverridePatch>>> = {}
    for (const h of PROMPT_HARNESSES) {
      const current = selections?.harnesses?.[h]
      if (current === undefined) continue
      const clearMap: Record<string, DshSectionOverridePatch> = {}
      for (const name of Object.keys(current)) clearMap[name] = 'inherit'
      if (Object.keys(clearMap).length > 0) harnesses[h] = clearMap
    }
    if (Object.keys(harnesses).length > 0) saveDshPatch({ harnesses })
  }

  const copySourceToExternal = (): void => {
    if (rows.length === 0) return
    const harnesses: Partial<Record<HarnessId, Record<string, DshSectionOverridePatch>>> = {}
    for (const target of EXTERNAL_HARNESSES) {
      if (target === copySource) continue
      const map: Record<string, DshSectionOverridePatch> = {}
      for (const row of rows) {
        if (row.alwaysShared) continue
        const desired = resolveDshSectionState(selections, copySource, row.name).enabled
        map[row.name] = nextDshSectionOverride(selections, target, row.name, desired)
      }
      if (Object.keys(map).length) harnesses[target] = map
    }
    if (Object.keys(harnesses).length) saveDshPatch({ harnesses })
  }

  const setRowExternal = (sectionName: string, targetEnabled: boolean | 'inherit'): void => {
    const harnesses: Partial<Record<HarnessId, Record<string, DshSectionOverridePatch>>> = {}
    for (const h of EXTERNAL_HARNESSES) {
      harnesses[h] = {
        [sectionName]: targetEnabled === 'inherit'
          ? 'inherit'
          : nextDshSectionOverride(selections, h, sectionName, targetEnabled),
      }
    }
    if (targetEnabled === 'inherit') {
      harnesses.dsh = { [sectionName]: 'inherit' }
    }
    saveDshPatch({ harnesses })
  }

  const setColState = (scope: Scope, targetEnabled: boolean | 'inherit'): void => {
    if (filtered.length === 0) return
    if (scope === 'shared') {
      if (targetEnabled === 'inherit') return
      const nextShared: Record<string, boolean> = {}
      for (const row of filtered) if (!row.alwaysShared) nextShared[row.name] = targetEnabled
      if (Object.keys(nextShared).length) saveDshPatch({ shared: nextShared })
      return
    }
    const nextMap: Record<string, DshSectionOverridePatch> = {}
    for (const row of filtered) {
      if (row.alwaysShared) continue
      nextMap[row.name] = targetEnabled === 'inherit'
        ? 'inherit'
        : nextDshSectionOverride(selections, scope, row.name, targetEnabled)
    }
    if (Object.keys(nextMap).length) saveDshPatch({ harnesses: { [scope]: nextMap } })
  }

  return (
    <div className={css.stack}>
      <div className={css.matrixToolbar}>
        <p className={css.cardDesc}>{t('prompts.matrix.lead')}</p>
        <input
          type="search"
          className={`${rowsCss.plate} ${rowsCss.search}`}
          value={query}
          placeholder={t('prompts.dsh.searchPlaceholder')}
          aria-label={t('prompts.dsh.searchPlaceholder')}
          onChange={event => { setQuery(event.target.value) }}
        />
        <div className={css.filterRow}>
          <div className={css.chipGroup}>
            {CATEGORIES.filter(cat => cat === 'all' || categoryCounts[cat] > 0).map(cat => (
              <button
                key={cat}
                type="button"
                className={css.filterChip}
                aria-pressed={category === cat}
                onClick={() => { setCategory(cat) }}
              >
                {t(`prompts.dsh.cat.${cat}`)} ({categoryCounts[cat]})
              </button>
            ))}
          </div>
          <div className={css.bulkBar}>
            <button type="button" className={rowsCss.textButton} disabled={loading} onClick={onRefresh}>
              {t('prompts.dsh.refresh')}
            </button>
            <button type="button" className={rowsCss.textButton} disabled={disabled || filtered.length === 0} onClick={clearFilteredShared}>
              {t('prompts.matrix.clearShared')}
            </button>
            <button type="button" className={rowsCss.textButton} disabled={disabled} onClick={resetAllOverrides}>
              {t('prompts.matrix.resetAll')}
            </button>
          </div>
        </div>
        {rows.length > 0 && (
          <div className={css.copyRow}>
            <span className={css.copyLabel}>{t('prompts.matrix.copyFrom')}</span>
            <select
              className={css.copySelect}
              aria-label={t('prompts.matrix.copyFrom')}
              value={copySource}
              disabled={disabled}
              onChange={event => { setCopySource(event.target.value as HarnessId) }}
            >
              {PROMPT_HARNESSES.map(h => (
                <option key={h} value={h}>{t(`harness.${h}`)}</option>
              ))}
            </select>
            <button
              type="button"
              className={css.filterChip}
              disabled={disabled}
              onClick={copySourceToExternal}
            >
              {t('prompts.matrix.copyApplyExternal')}
            </button>
          </div>
        )}
      </div>

      {rows.length === 0 ? (
        <p className={rowsCss.notice}>{loading ? t('prompts.dsh.loading') : t('prompts.dsh.empty')}</p>
      ) : filtered.length === 0 ? (
        <p className={rowsCss.notice}>{t('prompts.dsh.noMatch')}</p>
      ) : (
        <>
          <div className={css.matrixWrap}>
            <table className={css.matrixTable}>
              <thead>
                <tr>
                  <th className={css.matrixSectionCol}>{t('prompts.matrix.sectionCol')}</th>
                  <th className={css.matrixSharedCol}>
                    <div className={css.matrixColHead}>
                      <span className={css.matrixColTitle}>
                        <Mark svg={settingsMarkIcon()} className={rowsCss.scopeMark} />
                        {t('prompts.scope.shared')}
                      </span>
                      <div className={css.matrixColActions}>
                        <button type="button" className={css.miniAction} disabled={disabled} onClick={() => { setColState('shared', true) }}>
                          {t('prompts.matrix.colEnable')}
                        </button>
                        <button type="button" className={css.miniAction} disabled={disabled} onClick={() => { setColState('shared', false) }}>
                          {t('prompts.matrix.colDisable')}
                        </button>
                      </div>
                    </div>
                  </th>
                  {PROMPT_HARNESSES.map(h => (
                    <th key={h}>
                      <div className={css.matrixColHead}>
                        <span className={css.matrixColTitle} title={t(`harness.${h}`)}>
                          <Mark svg={harnessIcon(h)} className={rowsCss.scopeMark} />
                          {SHORT_HARNESS_LABEL[h]}
                        </span>
                        <div className={css.matrixColActions}>
                          <button type="button" className={css.miniAction} disabled={disabled} onClick={() => { setColState(h, true) }}>
                            {t('prompts.matrix.colEnable')}
                          </button>
                          <button type="button" className={css.miniAction} disabled={disabled} onClick={() => { setColState(h, false) }}>
                            {t('prompts.matrix.colDisable')}
                          </button>
                          <button type="button" className={css.miniAction} disabled={disabled} onClick={() => { setColState(h, 'inherit') }}>
                            {t('prompts.matrix.colReset')}
                          </button>
                        </div>
                      </div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filtered.map(row => {
                  const sharedOn = selections?.shared?.[row.name] === true
                  const sharedStateLabel = row.alwaysShared ? t('prompts.dsh.managed') : sharedOn ? t('prompts.dsh.origin.sharedOn') : t('prompts.dsh.origin.sharedOff')
                  const sharedTip = t('prompts.matrix.sharedTip')
                    .replace('{section}', () => row.name)
                    .replace('{state}', () => sharedStateLabel)
                  return (
                    <tr key={row.name}>
                      <td className={css.matrixSectionCol}>
                        <div className={css.matrixRowName}>
                          <span className={css.sectionName}>{row.name}</span>
                          {row.alwaysShared ? <span className={css.pill}>{t('prompts.dsh.managed')}</span> : <div className={css.matrixRowActions}>
                            <button type="button" className={css.miniAction} disabled={disabled} onClick={() => { setRowExternal(row.name, true) }}>
                              {t('prompts.matrix.rowEnableExternal')}
                            </button>
                            <button type="button" className={css.miniAction} disabled={disabled} onClick={() => { setRowExternal(row.name, false) }}>
                              {t('prompts.matrix.rowDisableExternal')}
                            </button>
                            <button type="button" className={css.miniAction} disabled={disabled} onClick={() => { setRowExternal(row.name, 'inherit') }}>
                              {t('prompts.matrix.rowReset')}
                            </button>
                          </div>}
                        </div>
                      </td>
                      <td className={css.matrixSharedCol}>
                        <button
                          type="button"
                          className={css.matrixCell}
                          data-state={sharedOn ? 'shared-on' : 'default-off'}
                          disabled={disabled || row.alwaysShared === true}
                          title={sharedTip}
                          aria-label={sharedTip}
                          aria-pressed={sharedOn}
                          onClick={() => { saveDshPatch({ shared: { [row.name]: !sharedOn } }) }}
                        >
                          {sharedOn ? '✓' : '·'}
                        </button>
                      </td>
                      {PROMPT_HARNESSES.map(h => {
                        const state = resolveDshSectionState(selections, h, row.name)
                        const originText = row.alwaysShared ? t('prompts.dsh.managed') : t(`prompts.dsh.origin.${state.origin}`)
                        const tip = t('prompts.matrix.cellTip')
                          .replace('{harness}', () => t(`harness.${h}`))
                          .replace('{section}', () => row.name)
                          .replace('{state}', () => originText)
                        const glyph = state.enabled ? '✓' : state.origin === 'override-off' ? '✕' : '·'
                        return (
                          <td key={h}>
                            <button
                              type="button"
                              className={css.matrixCell}
                              data-state={state.origin}
                              disabled={disabled || row.alwaysShared === true}
                              title={tip}
                              aria-label={tip}
                              aria-pressed={state.enabled}
                              onClick={() => {
                                const override = nextDshSectionOverride(selections, h, row.name)
                                saveDshPatch({ harnesses: { [h]: { [row.name]: override } } })
                              }}
                            >
                              {glyph}
                            </button>
                          </td>
                        )
                      })}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <div className={css.legend}>
            <span className={css.legendItem}>
              <span className={css.legendSwatch} data-state="shared-on">✓</span>
              {t('prompts.matrix.legendShared')} / {t('prompts.matrix.legendOverrideOn')}
            </span>
            <span className={css.legendItem}>
              <span className={css.legendSwatch} data-state="shared">✓</span>
              {t('prompts.matrix.legendInherited')}
            </span>
            <span className={css.legendItem}>
              <span className={css.legendSwatch} data-state="override-off">✕</span>
              {t('prompts.matrix.legendOverrideOff')}
            </span>
            <span className={css.legendItem}>
              <span className={css.legendSwatch} data-state="default-off">·</span>
              {t('prompts.matrix.legendOff')}
            </span>
          </div>
        </>
      )}
    </div>
  )
}

/**
 * Configure tiered system prompts across Shared and individual Harnesses.
 * @param props Locale and confirmed settings model.
 * @returns Scope configuration view and batch matrix view.
 */
export function SystemPromptsPanel({ t, model: stored, active = true }: Props & { active?: boolean }) {
  const [view, setView] = useState<ViewMode>('scope')
  const [scope, setScope] = useState<Scope>('shared')
  const [showCollab, setShowCollab] = useState(false)
  const { catalog, loading, refresh } = useDshPromptCatalog(active)

  // Project live registrations into every view without writing them to the user's selections.
  const model = useMemo(() => {
    const managed = new Set(catalog.sections.filter(row => row.alwaysShared).map(row => row.name))
    if (!managed.size) return stored
    const selections = stored.settings.dshPromptSections
    const shared = { ...selections?.shared }
    for (const name of managed) shared[name] = true
    const harnesses = { ...selections?.harnesses }
    for (const id of PROMPT_HARNESSES) {
      const overrides = harnesses[id]
      if (overrides) harnesses[id] = Object.fromEntries(Object.entries(overrides).filter(([name]) => !managed.has(name)))
    }
    return { ...stored, settings: { ...stored.settings, dshPromptSections: { shared, harnesses } } }
  }, [catalog.sections, stored])

  const catalogRows = useMemo(
    () => mergeCatalogRows(catalog.sections, model.settings.dshPromptSections),
    [catalog.sections, model.settings.dshPromptSections],
  )

  const tabs = SCOPES.map(value => ({
    value,
    label: value === 'shared' ? t('prompts.scope.shared') : t(`harness.${value}`),
    mark: value === 'shared' ? settingsMarkIcon() : harnessIcon(value),
    badge: scopeBadgeCount(value, model),
  }))

  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let next: number
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = tabs.length - 1
    else return
    event.preventDefault()
    const target = tabs[next]
    if (target === undefined) return
    model.flush()
    setScope(target.value)
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]').item(next)?.focus()
  }

  const sourceLabel = catalog.source === 'live'
    ? t('prompts.dsh.sourceLive')
    : catalog.source === 'cached'
      ? t('prompts.dsh.sourceCached')
      : catalog.source === 'global'
        ? t('prompts.dsh.sourceGlobal')
        : t('prompts.dsh.sourceUnavailable')

  return (
    <div className={css.root} aria-label={t('settings.tab.prompts')}>
      <div className={css.topBar}>
        <div className={css.viewSwitch} role="group" aria-label={t('prompts.view.label')}>
          <button
            type="button"
            className={css.viewButton}
            aria-pressed={view === 'scope'}
            onClick={() => { model.flush(); setView('scope') }}
          >
            {t('prompts.view.scope')}
          </button>
          <button
            type="button"
            className={css.viewButton}
            aria-pressed={view === 'matrix'}
            onClick={() => { model.flush(); setView('matrix') }}
          >
            {t('prompts.view.matrix')}
          </button>
        </div>
        <div className={css.topMeta}>
          <span className={css.sourcePill}>
            <span className={css.sourceDot} data-source={catalog.source} />
            {sourceLabel}
          </span>
        </div>
      </div>

      {view === 'matrix' ? (
        <BatchMatrixView t={t} model={model} rows={catalogRows} loading={loading} onRefresh={() => { void refresh() }} />
      ) : (
        <>
          <div className={css.scopeGrid} role="tablist" aria-label={t('prompts.scope.label')}>
            {tabs.map((item, index) => (
              <button
                key={item.value}
                type="button"
                role="tab"
                id={`${SCOPE_CONTROL_ID}-${item.value}-tab`}
                aria-selected={scope === item.value}
                aria-controls={`${SCOPE_CONTROL_ID}-${item.value}-panel`}
                tabIndex={scope === item.value ? 0 : -1}
                className={css.scopeTile}
                onClick={() => { model.flush(); setScope(item.value) }}
                onKeyDown={event => { move(event, index) }}
              >
                <Mark svg={item.mark} className={rowsCss.scopeMark} />
                <span className={css.scopeTileLabel}>{item.label}</span>
                {item.badge > 0 && <span className={css.scopeCount}>{item.badge}</span>}
              </button>
            ))}
          </div>

          <section className={css.card} aria-label={t('prompts.collab.title')}>
            <div className={css.cardHeader}>
              <div className={css.cardHeading}>
                <div className={css.cardTitleRow}>
                  <span className={css.cardTitle}>{t('prompts.collab.title')}</span>
                  <span className={css.pill}>{t('prompts.collab.badge')}</span>
                </div>
                <p className={css.cardDesc}>{t('prompts.collab.desc')}</p>
              </div>
              <div className={css.cardHeaderActions}>
                <button
                  type="button"
                  className={rowsCss.textButton}
                  onClick={() => { setShowCollab(prev => !prev) }}
                >
                  {showCollab ? t('prompts.collab.hide') : t('prompts.collab.show')}
                </button>
              </div>
            </div>
            {showCollab && <pre className={css.readonlyPre}>{catalog.collaborationPrompt}</pre>}
          </section>

          {SCOPES.map(value => (
            <div
              key={value}
              role="tabpanel"
              id={`${SCOPE_CONTROL_ID}-${value}-panel`}
              aria-labelledby={`${SCOPE_CONTROL_ID}-${value}-tab`}
              hidden={scope !== value}
            >
              <div className={css.stack}>
                <DshSectionsCard
                  t={t}
                  model={model}
                  scope={value}
                  rows={catalogRows}
                  loading={loading}
                  onRefresh={() => { void refresh() }}
                />
                <CustomPromptCard
                  t={t}
                  model={model}
                  scope={value}
                  value={value === 'shared'
                    ? model.settings.systemPromptAppend ?? {}
                    : model.settings.harnessSystemPrompts?.[value] ?? {}}
                  catalogRows={catalogRows}
                />
              </div>
            </div>
          ))}
        </>
      )}
    </div>
  )
}
