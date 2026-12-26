/**
 * Unified "Tools & prompts" settings panel merging plugin/MCP tool sharing and
 * DSH system prompt management into a single plugin-centric experience.
 *
 * Views:
 * 1. By plugin (`bundles`): One-click switch per plugin / MCP / built-in group
 *    atomically toggling both its prompt sections and tools, with expandable
 *    per-item fine-tuning.
 * 2. Custom prompts (`custom`): Read-only collaboration prompt + shared and
 *    per-Harness custom prompt editors with assembly order preview.
 * 3. Prompt matrix (`matrix`): Cross-Harness per-section override matrix.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  CORE_PROMPTS_BUNDLE_ID,
  OFFICIAL_STANDALONE_BUNDLE_ID,
  SHARED_CAPABILITIES_CATALOG_ROUTE,
  buildBundlesTogglePatch,
  computeBundleStatus,
  countPromptHarnessOverrides,
  type CapabilityBundleKind,
  type SharedCapabilitiesCatalog,
  type SharedCapabilityBundle,
} from '../plugin-bundles-contract.ts'
import {
  COLLABORATION_SYSTEM_PROMPT,
  PROMPT_HARNESSES,
} from '../system-prompts.ts'
import { GLYPH_RELAY } from './glyphs.ts'
import { AUTO_INJECTED } from './HandoffPanel.tsx'
import { harnessIcon, settingsMarkIcon } from './icons.ts'
import { Mark } from './Mark.tsx'
import type { HarnessSettingsModel } from './settingsState.ts'
import {
  BatchMatrixView,
  CustomPromptCard,
  SCOPES,
  SCOPE_CONTROL_ID,
  formatChars,
  mergeCatalogRows,
  scopeBadgeCount,
  type Scope,
} from './SystemPromptsPanel.tsx'
import { toolDisplay } from './toolDisplay.ts'
import rowsCss from './SettingsRows.module.css'
import promptCss from './SystemPromptsPanel.module.css'
import css from './ToolsAndPromptsPanel.module.css'

type PanelView = 'bundles' | 'custom' | 'matrix'
type BundleFilter = 'all' | 'plugin' | 'mcp' | 'official' | 'enabled'

const FILTER_OPTIONS: readonly BundleFilter[] = ['all', 'plugin', 'mcp', 'official', 'enabled']

const CHEVRON_SVG = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5L10.5 8 6 12.5"/></svg>'

interface Props extends PropsLocale<'federatedHarness'> {
  readonly model: HarnessSettingsModel
  readonly active?: boolean
}

function localizedBundleLabel(t: Props['t'], bundle: SharedCapabilityBundle): string {
  if (bundle.id === OFFICIAL_STANDALONE_BUNDLE_ID) return t('capabilities.bundle.officialStandalone')
  if (bundle.id === CORE_PROMPTS_BUNDLE_ID) return t('capabilities.bundle.corePrompts')
  return bundle.label
}

function kindBadgeLabel(t: Props['t'], kind: CapabilityBundleKind): string {
  return t(`capabilities.kind.${kind}`)
}

function useCapabilitiesCatalog(active: boolean, teamDep: unknown) {
  const [catalog, setCatalog] = useState<SharedCapabilitiesCatalog>({
    bundles: [],
    automaticallyShared: [],
    promptSource: 'unavailable',
    collaborationPrompt: COLLABORATION_SYSTEM_PROMPT,
  })
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const controllerRef = useRef<AbortController | undefined>(undefined)

  const refresh = useCallback(async () => {
    if (typeof fetch !== 'function') return
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setLoading(true)
    try {
      const response = await fetch(SHARED_CAPABILITIES_CATALOG_ROUTE, { signal: controller.signal })
      if (!response.ok) throw new Error(`capabilities catalog failed: ${String(response.status)}`)
      const body = await response.json() as Partial<SharedCapabilitiesCatalog>
      if (controller.signal.aborted) return
      setCatalog({
        bundles: Array.isArray(body.bundles) ? body.bundles : [],
        automaticallyShared: Array.isArray(body.automaticallyShared) ? body.automaticallyShared : [],
        promptSource: body.promptSource ?? 'unavailable',
        collaborationPrompt: typeof body.collaborationPrompt === 'string' && body.collaborationPrompt.trim() !== ''
          ? body.collaborationPrompt
          : COLLABORATION_SYSTEM_PROMPT,
        ...(body.updatedAt === undefined ? {} : { updatedAt: body.updatedAt }),
      })
      setFailed(false)
    } catch {
      if (!controller.signal.aborted) setFailed(true)
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    void refresh()
    return () => { controllerRef.current?.abort() }
  }, [active, refresh, teamDep])

  return { catalog, loading, failed, refresh }
}

interface BundleRowProps {
  readonly t: Props['t']
  readonly bundle: SharedCapabilityBundle
  readonly model: HarnessSettingsModel
  readonly disabled: boolean
  readonly loading: boolean
  readonly expanded: boolean
  readonly needle: string
  readonly onToggleExpand: () => void
  readonly onToggleBundle: (bundle: SharedCapabilityBundle, nextEnabled: boolean) => void
  readonly onToggleTool: (toolName: string, nextEnabled: boolean) => void
  readonly onTogglePrompt: (sectionName: string, nextEnabled: boolean) => void
}

function BundleRow({
  t,
  bundle,
  model,
  disabled,
  loading,
  expanded,
  needle,
  onToggleExpand,
  onToggleBundle,
  onToggleTool,
  onTogglePrompt,
}: BundleRowProps) {
  const [previewSection, setPreviewSection] = useState<string | undefined>(undefined)
  const displayLabel = localizedBundleLabel(t, bundle)
  const sharedTools = model.settings.sharedTools
  const promptSelections = model.settings.dshPromptSections
  const status = computeBundleStatus(bundle, sharedTools, promptSelections)

  const headerMatches = needle === ''
    || displayLabel.toLowerCase().includes(needle)
    || (bundle.packageName?.toLowerCase().includes(needle) ?? false)
    || (bundle.description?.toLowerCase().includes(needle) ?? false)
  const visiblePrompts = headerMatches
    ? bundle.prompts
    : bundle.prompts.filter(prompt =>
        prompt.name.toLowerCase().includes(needle)
        || (prompt.externalText ?? prompt.text).toLowerCase().includes(needle))
  const visibleTools = headerMatches
    ? bundle.tools
    : bundle.tools.filter(tool =>
        tool.name.toLowerCase().includes(needle)
        || tool.description.toLowerCase().includes(needle))

  const masterChecked = status.state === 'on' || status.state === 'managed'
  const masterDisabled = disabled || loading || status.state === 'managed'

  const showPackageSub = bundle.packageName !== undefined
    && bundle.packageName.toLowerCase() !== displayLabel.toLowerCase()

  return (
    <div className={css.bundleCard} data-bundle-id={bundle.id}>
      <div className={css.bundleHeader}>
        <button
          type="button"
          className={css.bundleToggleArea}
          aria-expanded={expanded}
          aria-label={`${expanded ? t('capabilities.bundle.collapse') : t('capabilities.bundle.expand')} · ${displayLabel}`}
          onClick={onToggleExpand}
        >
          <span className={css.chevron} data-open={expanded ? 'true' : 'false'} aria-hidden="true">
            <Mark svg={CHEVRON_SVG} />
          </span>
          <span className={css.bundleMeta}>
            <span className={css.bundleTitleLine}>
              <span className={css.bundleTitle}>{displayLabel}</span>
              <span className={promptCss.pill}>{kindBadgeLabel(t, bundle.kind)}</span>
              {showPackageSub && <span className={css.bundlePkg}>{bundle.packageName}</span>}
            </span>
            {bundle.description && <span className={css.bundleDesc}>{bundle.description}</span>}
          </span>
        </button>

        <div className={css.bundleRight}>
          <div className={css.bundleStats}>
            {status.promptsTotal > 0 && (
              <span className={css.statChip} data-active={status.promptsEnabled > 0 ? 'true' : 'false'}>
                {t('capabilities.bundle.promptsCount')
                  .replace('{enabled}', () => String(status.promptsEnabled))
                  .replace('{total}', () => String(status.promptsTotal))}
              </span>
            )}
            {status.toolsTotal > 0 && (
              <span className={css.statChip} data-active={status.toolsEnabled > 0 ? 'true' : 'false'}>
                {t('capabilities.bundle.toolsCount')
                  .replace('{enabled}', () => String(status.toolsEnabled))
                  .replace('{total}', () => String(status.toolsTotal))}
              </span>
            )}
            {status.state === 'partial' && (
              <span className={promptCss.pill} data-tone="warn">{t('capabilities.bundle.partial')}</span>
            )}
            {status.state === 'managed' && (
              <span className={promptCss.pill} data-tone="brand">{t('capabilities.bundle.managed')}</span>
            )}
            {status.hasHarnessOverrides && (
              <span className={promptCss.pill} data-tone="warn">{t('capabilities.bundle.overrides')}</span>
            )}
          </div>
          <Switch
            checked={masterChecked}
            disabled={masterDisabled}
            label={displayLabel}
            onChange={next => { onToggleBundle(bundle, next) }}
          />
        </div>
      </div>

      {expanded && (
        <div className={css.bundleBody}>
          {visiblePrompts.length > 0 && (
            <div className={css.subSection}>
              <span className={css.subHeading}>{t('capabilities.sub.prompts')}</span>
              <div className={css.subList}>
                {visiblePrompts.map(prompt => {
                  const preview = prompt.externalText ?? prompt.text
                  const checked = prompt.alwaysShared === true
                    ? true
                    : promptSelections?.shared?.[prompt.name] === true
                  const isPreviewOpen = previewSection === prompt.name
                  const overrides = prompt.alwaysShared === true
                    ? []
                    : countPromptHarnessOverrides(promptSelections, prompt.name)

                  return (
                    <div key={prompt.name} className={css.subItem}>
                      <div className={css.subRow}>
                        <div className={css.subMain}>
                          <div className={css.subNameLine}>
                            <span className={css.subName}>{prompt.name}</span>
                            {prompt.alwaysShared === true && (
                              <span className={promptCss.pill} data-tone="brand">{t('prompts.dsh.managed')}</span>
                            )}
                            {overrides.length > 0 && (
                              <span className={promptCss.pill} data-tone="warn">
                                {t('capabilities.bundle.overrideCount').replace('{count}', () => String(overrides.length))}
                              </span>
                            )}
                            <span className={promptCss.sectionChars}>
                              {preview.length > 0 ? formatChars(t, preview.length) : t('prompts.dsh.emptyContent')}
                            </span>
                          </div>
                        </div>
                        <div className={css.subControls}>
                          {preview.length > 0 && (
                            <button
                              type="button"
                              className={rowsCss.textButton}
                              onClick={() => { setPreviewSection(isPreviewOpen ? undefined : prompt.name) }}
                            >
                              {isPreviewOpen ? t('prompts.dsh.previewHide') : t('prompts.dsh.previewShow')}
                            </button>
                          )}
                          <Switch
                            checked={checked}
                            disabled={disabled || prompt.alwaysShared === true}
                            label={`${t('prompts.scope.shared')} · ${prompt.name}`}
                            onChange={next => { onTogglePrompt(prompt.name, next) }}
                          />
                        </div>
                      </div>
                      {isPreviewOpen && <pre className={promptCss.readonlyPre}>{preview}</pre>}
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {visibleTools.length > 0 && (
            <div className={css.subSection}>
              <span className={css.subHeading}>{t('capabilities.sub.tools')}</span>
              <div className={css.subList}>
                {visibleTools.map(tool => {
                  const checked = tool.alwaysShared === true
                    ? true
                    : (sharedTools?.[tool.name] ?? tool.shared) === true
                  return (
                    <div key={tool.name} className={css.subItem}>
                      <div className={css.subRow}>
                        <div className={css.subMain}>
                          <div className={css.subNameLine}>
                            <span className={css.subName}>{tool.name}</span>
                            {tool.alwaysShared === true && (
                              <span className={promptCss.pill} data-tone="brand">{t('prompts.dsh.managed')}</span>
                            )}
                          </div>
                          {tool.description !== '' && <span className={css.subDesc}>{tool.description}</span>}
                        </div>
                        <div className={css.subControls}>
                          <Switch
                            checked={checked}
                            disabled={disabled || loading || tool.alwaysShared === true}
                            label={tool.name}
                            onChange={next => { onToggleTool(tool.name, next) }}
                          />
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Render the unified "Tools & prompts" settings panel.
 */
export function ToolsAndPromptsPanel({ t, model: stored, active = true }: Props) {
  const [view, setView] = useState<PanelView>('bundles')
  const [filter, setFilter] = useState<BundleFilter>('all')
  const [query, setQuery] = useState('')
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [showAlways, setShowAlways] = useState(false)
  const [scope, setScope] = useState<Scope>('shared')
  const [showCollab, setShowCollab] = useState(false)

  const { catalog, loading, failed, refresh } = useCapabilitiesCatalog(active, stored.settings.team)
  const disabled = stored.loading || stored.error === 'load'

  // Flatten all prompt sections from bundles for the Custom Prompts preview & Batch Matrix view.
  const allPromptSections = useMemo(() => {
    const list = catalog.bundles.flatMap(bundle => bundle.prompts)
    return list.sort((a, b) => a.index - b.index)
  }, [catalog.bundles])

  // Project live alwaysShared prompts into the view model without mutating stored settings.
  const model = useMemo(() => {
    const managed = new Set(allPromptSections.filter(row => row.alwaysShared).map(row => row.name))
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
  }, [allPromptSections, stored])

  const catalogRows = useMemo(
    () => mergeCatalogRows(allPromptSections, model.settings.dshPromptSections),
    [allPromptSections, model.settings.dshPromptSections],
  )

  const filterCounts = useMemo(() => {
    const counts: Record<BundleFilter, number> = {
      all: catalog.bundles.length,
      plugin: 0,
      mcp: 0,
      official: 0,
      enabled: 0,
    }
    for (const bundle of catalog.bundles) {
      if (bundle.kind === 'plugin') counts.plugin += 1
      else if (bundle.kind === 'mcp') counts.mcp += 1
      else counts.official += 1
      const status = computeBundleStatus(bundle, model.settings.sharedTools, model.settings.dshPromptSections)
      if (status.state !== 'off') counts.enabled += 1
    }
    return counts
  }, [catalog.bundles, model.settings.dshPromptSections, model.settings.sharedTools])

  const needle = query.trim().toLowerCase()

  const filteredBundles = useMemo(() => {
    return catalog.bundles.filter(bundle => {
      if (filter === 'plugin' && bundle.kind !== 'plugin') return false
      if (filter === 'mcp' && bundle.kind !== 'mcp') return false
      if (filter === 'official' && bundle.kind !== 'official' && bundle.kind !== 'core') return false
      if (filter === 'enabled') {
        const status = computeBundleStatus(bundle, model.settings.sharedTools, model.settings.dshPromptSections)
        if (status.state === 'off') return false
      }
      if (needle === '') return true
      const label = localizedBundleLabel(t, bundle).toLowerCase()
      if (label.includes(needle)) return true
      if (bundle.packageName?.toLowerCase().includes(needle)) return true
      if (bundle.description?.toLowerCase().includes(needle)) return true
      if (bundle.tools.some(tool => tool.name.toLowerCase().includes(needle) || tool.description.toLowerCase().includes(needle))) {
        return true
      }
      if (bundle.prompts.some(prompt =>
        prompt.name.toLowerCase().includes(needle)
        || (prompt.externalText ?? prompt.text).toLowerCase().includes(needle),
      )) {
        return true
      }
      return false
    })
  }, [catalog.bundles, filter, model.settings.dshPromptSections, model.settings.sharedTools, needle, t])

  // Auto-expand bundles whose inner tools/prompts match the active search query (when label alone didn't match).
  const autoExpandedIds = useMemo(() => {
    if (needle === '') return new Set<string>()
    const set = new Set<string>()
    for (const bundle of filteredBundles) {
      const labelMatch = localizedBundleLabel(t, bundle).toLowerCase().includes(needle)
        || (bundle.packageName?.toLowerCase().includes(needle) ?? false)
      if (!labelMatch) set.add(bundle.id)
    }
    return set
  }, [filteredBundles, needle, t])

  const extensionBundles = useMemo(
    () => filteredBundles.filter(bundle => bundle.kind === 'plugin' || bundle.kind === 'mcp'),
    [filteredBundles],
  )
  const officialBundles = useMemo(
    () => filteredBundles.filter(bundle => bundle.kind === 'official' || bundle.kind === 'core'),
    [filteredBundles],
  )

  const toggleExpand = (bundleId: string): void => {
    setExpandedIds(prev => {
      const next = new Set(prev)
      if (next.has(bundleId)) next.delete(bundleId)
      else next.add(bundleId)
      return next
    })
  }

  const toggleBundle = (bundle: SharedCapabilityBundle, nextEnabled: boolean): void => {
    const patch = buildBundlesTogglePatch([bundle], nextEnabled)
    if (patch.sharedTools === undefined && patch.dshPromptSections === undefined) return
    model.save(patch)
  }

  const toggleVisibleBundles = (nextEnabled: boolean): void => {
    const patch = buildBundlesTogglePatch(filteredBundles, nextEnabled)
    if (patch.sharedTools === undefined && patch.dshPromptSections === undefined) return
    model.save(patch)
  }

  const toggleTool = (toolName: string, nextEnabled: boolean): void => {
    model.save({ sharedTools: { [toolName]: nextEnabled } })
  }

  const togglePrompt = (sectionName: string, nextEnabled: boolean): void => {
    model.save({ dshPromptSections: { shared: { [sectionName]: nextEnabled } } })
  }

  const hasConfigurableVisible = useMemo(() => {
    const patch = buildBundlesTogglePatch(filteredBundles, true)
    return patch.sharedTools !== undefined || patch.dshPromptSections !== undefined
  }, [filteredBundles])

  const sourceLabel = catalog.promptSource === 'live'
    ? t('prompts.dsh.sourceLive')
    : catalog.promptSource === 'cached'
      ? t('prompts.dsh.sourceCached')
      : catalog.promptSource === 'global'
        ? t('prompts.dsh.sourceGlobal')
        : t('prompts.dsh.sourceUnavailable')

  const scopeTabs = SCOPES.map(value => ({
    value,
    label: value === 'shared' ? t('prompts.scope.shared') : t(`harness.${value}`),
    mark: value === 'shared' ? settingsMarkIcon() : harnessIcon(value),
    badge: scopeBadgeCount(value, model),
  }))

  const moveScope = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let next: number
    if (event.key === 'ArrowRight') next = (index + 1) % scopeTabs.length
    else if (event.key === 'ArrowLeft') next = (index + scopeTabs.length - 1) % scopeTabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = scopeTabs.length - 1
    else return
    event.preventDefault()
    const target = scopeTabs[next]
    if (target === undefined) return
    model.flush()
    setScope(target.value)
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]').item(next)?.focus()
  }

  const renderBundleList = (list: readonly SharedCapabilityBundle[]) => (
    <div className={css.bundleList}>
      {list.map(bundle => (
        <BundleRow
          key={bundle.id}
          t={t}
          bundle={bundle}
          model={model}
          disabled={disabled}
          loading={loading}
          expanded={expandedIds.has(bundle.id) || autoExpandedIds.has(bundle.id)}
          needle={needle}
          onToggleExpand={() => { toggleExpand(bundle.id) }}
          onToggleBundle={toggleBundle}
          onToggleTool={toggleTool}
          onTogglePrompt={togglePrompt}
        />
      ))}
    </div>
  )

  return (
    <div className={promptCss.root} aria-label={t('settings.tab.toolsAndPrompts')}>
      <div className={promptCss.topBar}>
        <div className={promptCss.viewSwitch} role="group" aria-label={t('capabilities.view.label')}>
          <button
            type="button"
            className={promptCss.viewButton}
            aria-pressed={view === 'bundles'}
            onClick={() => { model.flush(); setView('bundles') }}
          >
            {t('capabilities.view.bundles')}
          </button>
          <button
            type="button"
            className={promptCss.viewButton}
            aria-pressed={view === 'custom'}
            onClick={() => { model.flush(); setView('custom') }}
          >
            {t('capabilities.view.custom')}
          </button>
          <button
            type="button"
            className={promptCss.viewButton}
            aria-pressed={view === 'matrix'}
            onClick={() => { model.flush(); setView('matrix') }}
          >
            {t('capabilities.view.matrix')}
          </button>
        </div>
        <div className={promptCss.topMeta}>
          <span className={promptCss.sourcePill}>
            <span className={promptCss.sourceDot} data-source={catalog.promptSource} />
            {sourceLabel}
          </span>
        </div>
      </div>

      {view === 'bundles' && (
        <div className={promptCss.stack}>
          <section className={promptCss.card} aria-label={t('capabilities.view.bundles')}>
            <div className={promptCss.cardHeader}>
              <div className={promptCss.cardHeading}>
                <div className={promptCss.cardTitleRow}>
                  <span className={promptCss.cardTitle}>{t('settings.tab.toolsAndPrompts')}</span>
                </div>
                <p className={promptCss.cardDesc}>{t('capabilities.lead')}</p>
              </div>
              <div className={promptCss.cardHeaderActions}>
                <button type="button" className={rowsCss.textButton} disabled={loading} onClick={() => { void refresh() }}>
                  {t('prompts.dsh.refresh')}
                </button>
              </div>
            </div>

            <div className={promptCss.filterBar}>
              <input
                type="search"
                className={`${rowsCss.plate} ${rowsCss.search}`}
                value={query}
                placeholder={t('capabilities.searchPlaceholder')}
                aria-label={t('capabilities.searchPlaceholder')}
                onChange={event => { setQuery(event.target.value) }}
              />
              {failed && (
                <div className={rowsCss.actions} role="alert">
                  <span className={`${rowsCss.status} ${rowsCss.statusError}`}>{t('capabilities.loadError')}</span>
                  <button type="button" className={rowsCss.textButton} disabled={loading} onClick={() => { void refresh() }}>
                    {t('settings.retry')}
                  </button>
                </div>
              )}
              <div className={promptCss.filterRow}>
                <div className={promptCss.chipGroup}>
                  {FILTER_OPTIONS.filter(key => key === 'all' || key === 'enabled' || filterCounts[key] > 0).map(key => (
                    <button
                      key={key}
                      type="button"
                      className={promptCss.filterChip}
                      aria-pressed={filter === key}
                      onClick={() => { setFilter(key) }}
                    >
                      {t(`capabilities.filter.${key}`)} ({filterCounts[key]})
                    </button>
                  ))}
                </div>
                <div className={promptCss.bulkBar}>
                  <button
                    type="button"
                    className={rowsCss.textButton}
                    disabled={disabled || loading || !hasConfigurableVisible}
                    onClick={() => { toggleVisibleBundles(true) }}
                  >
                    {t('capabilities.bulk.enableAll')}
                  </button>
                  <button
                    type="button"
                    className={rowsCss.textButton}
                    disabled={disabled || loading || !hasConfigurableVisible}
                    onClick={() => { toggleVisibleBundles(false) }}
                  >
                    {t('capabilities.bulk.disableAll')}
                  </button>
                </div>
              </div>
            </div>

            {loading && catalog.bundles.length === 0 ? (
              <p className={rowsCss.notice}>{t('settings.loading')}</p>
            ) : catalog.bundles.length === 0 ? (
              <p className={rowsCss.notice}>{t('capabilities.empty')}</p>
            ) : filteredBundles.length === 0 ? (
              <p className={rowsCss.notice}>{t('capabilities.searchEmpty')}</p>
            ) : (
              <div className={css.bundleGroups}>
                {extensionBundles.length > 0 && (
                  <div className={css.bundleSection}>
                    <div className={css.bundleSectionHeading}>
                      <span>{t('capabilities.section.extensions')}</span>
                      <span>{extensionBundles.length}</span>
                    </div>
                    {renderBundleList(extensionBundles)}
                  </div>
                )}
                {officialBundles.length > 0 && (
                  <div className={css.bundleSection}>
                    <div className={css.bundleSectionHeading}>
                      <span>{t('capabilities.section.official')}</span>
                      <span>{officialBundles.length}</span>
                    </div>
                    {renderBundleList(officialBundles)}
                  </div>
                )}
              </div>
            )}
          </section>

          <div className={css.autoFooter}>
            <div className={css.autoRow}>
              <span className={css.autoTitle}>
                <Mark svg={GLYPH_RELAY} className={rowsCss.mark} />
                {t('handoff.tools.autoInjected')}
              </span>
              <button
                type="button"
                className={rowsCss.textButton}
                aria-expanded={showAlways}
                onClick={() => { setShowAlways(prev => !prev) }}
              >
                {showAlways ? t('handoff.tools.hideAlways') : t('handoff.tools.showAlways')}
              </button>
            </div>
            {showAlways && (
              <div className={rowsCss.chips}>
                {[...AUTO_INJECTED, ...catalog.automaticallyShared].map(name => {
                  const spec = toolDisplay(name)
                  return (
                    <span key={name} className={rowsCss.chip} title={name}>
                      {spec ? <><spec.Icon size={14} />{t(spec.title)}</> : name}
                    </span>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {view === 'custom' && (
        <div className={promptCss.stack}>
          <div className={promptCss.scopeGrid} role="tablist" aria-label={t('prompts.scope.label')}>
            {scopeTabs.map((item, index) => (
              <button
                key={item.value}
                type="button"
                role="tab"
                id={`${SCOPE_CONTROL_ID}-${item.value}-tab`}
                aria-selected={scope === item.value}
                aria-controls={`${SCOPE_CONTROL_ID}-${item.value}-panel`}
                tabIndex={scope === item.value ? 0 : -1}
                className={promptCss.scopeTile}
                onClick={() => { model.flush(); setScope(item.value) }}
                onKeyDown={event => { moveScope(event, index) }}
              >
                <Mark svg={item.mark} className={rowsCss.scopeMark} />
                <span className={promptCss.scopeTileLabel}>{item.label}</span>
                {item.badge > 0 && <span className={promptCss.scopeCount}>{item.badge}</span>}
              </button>
            ))}
          </div>

          <section className={promptCss.card} aria-label={t('prompts.collab.title')}>
            <div className={promptCss.cardHeader}>
              <div className={promptCss.cardHeading}>
                <div className={promptCss.cardTitleRow}>
                  <span className={promptCss.cardTitle}>{t('prompts.collab.title')}</span>
                  <span className={promptCss.pill}>{t('prompts.collab.badge')}</span>
                </div>
                <p className={promptCss.cardDesc}>{t('prompts.collab.desc')}</p>
              </div>
              <div className={promptCss.cardHeaderActions}>
                <button
                  type="button"
                  className={rowsCss.textButton}
                  onClick={() => { setShowCollab(prev => !prev) }}
                >
                  {showCollab ? t('prompts.collab.hide') : t('prompts.collab.show')}
                </button>
              </div>
            </div>
            {showCollab && <pre className={promptCss.readonlyPre}>{catalog.collaborationPrompt}</pre>}
          </section>

          {SCOPES.map(value => (
            <div
              key={value}
              role="tabpanel"
              id={`${SCOPE_CONTROL_ID}-${value}-panel`}
              aria-labelledby={`${SCOPE_CONTROL_ID}-${value}-tab`}
              hidden={scope !== value}
            >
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
          ))}
        </div>
      )}

      {view === 'matrix' && (
        <BatchMatrixView
          t={t}
          model={model}
          rows={catalogRows}
          loading={loading}
          onRefresh={() => { void refresh() }}
        />
      )}
    </div>
  )
}
