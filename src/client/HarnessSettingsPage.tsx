import { ExtensionsPanel } from './ExtensionsPanel.tsx'
import type { ExtensionActions } from './extension-manager.ts'
import { TOGETHER_EXTENSION_SETTINGS_SLOT, type TogetherExtensionSettingsOwnerProps } from './extension-settings-contract.ts'
/** Tabbed Harness settings on one row anatomy and the host's own controls. */
import { Component, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ErrorInfo, type ReactNode } from 'react'
import { Button, IconSlidersTwoOutlineRegular, SegmentedTabs, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SegmentedTab } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { experiments } from '../experiments.ts'
import { BRIDGE_SETTINGS_ROUTE } from '../invocations.ts'
import { clientLocaleHeaders } from './client-locale-header.ts'
import type { HarnessQuotaLoader } from './HarnessQuota.tsx'
import { ExperimentalSettings } from './ExperimentalSettings.tsx'
import { HarnessAppearancePanel } from './HarnessAppearancePanel.tsx'
import { ToolSummaryPanel } from './ToolSummaryPanel.tsx'
import { HarnessManagePanel, type HarnessModelLoader, type HarnessRuntimeLoader } from './HarnessManagePanel.tsx'
import { HandoffSettingsSection } from './HandoffPanel.tsx'
import { ToolsAndPromptsPanel } from './ToolsAndPromptsPanel.tsx'
import { AutoApprovePanel, type AutoApprovePanelProps } from './AutoApprovePanel.tsx'
import { CostControlPanel } from './CostControlPanel.tsx'
import { TeamMembersPanel, type DshModelCatalogLoader } from './TeamMembersPanel.tsx'
import type { SubscribeNativeCatalog } from './model-catalog-events.ts'
import { GLYPH_MEMBER, GLYPH_RELAY, GLYPH_SHIELD } from './glyphs.ts'
import { Mark } from './Mark.tsx'
import { SaveStatus } from './SaveStatus.tsx'
import { PluginActions } from './PluginActions.tsx'
import { useHarnessSettings } from './settingsState.ts'
import type { SuiteUpdateState, SuiteUpdateStore } from './update-checker-store.ts'
import css from './HarnessSettings.module.css'
import rows from './SettingsRows.module.css'

const EMPTY_UPDATE_STATE: SuiteUpdateState = {
  autoCheckEnabled: true,
  checking: false,
  items: [],
  availableUpdates: [],
  heldBackUpdates: [],
  toast: null,
  centerOpen: false,
}
const NOOP_UPDATE_SUBSCRIBE = () => () => {}

interface Props extends PropsLocale<'federatedHarness'>, ExtensionActions {
  readonly close?: () => void
  readonly renderSlot?: (
    name: typeof TOGETHER_EXTENSION_SETTINGS_SLOT,
    owner: TogetherExtensionSettingsOwnerProps,
    options?: { readonly entryKey?: string },
  ) => ReactNode
  readonly loadModels: HarnessModelLoader
  readonly loadQuota: HarnessQuotaLoader
  readonly loadRuntime: HarnessRuntimeLoader
  readonly loadDshModels: DshModelCatalogLoader
  readonly subscribeReviewCatalog?: AutoApprovePanelProps['subscribeCatalog']
  readonly subscribeNativeCatalog?: SubscribeNativeCatalog
  readonly updateStore?: SuiteUpdateStore
}

const TABS = ['general', 'tools', 'team', 'approvals', 'cost', 'extensions'] as const
type Tab = typeof TABS[number]
type PageDirection = 'forward' | 'back'

/** Duration matching the CSS panel slide transition in HarnessSettings.module.css. */
const PAGE_TRANSITION_MS = 240

const GLYPH_COST = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7v10M14.8 9.6c0-1.1-1.2-1.9-2.8-1.9s-2.8.8-2.8 1.9c0 2.5 5.6 1.7 5.6 4.4 0 1.2-1.2 2-2.8 2s-2.8-.8-2.8-2"/></svg>'
const GLYPH_EXTENSIONS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6"/><path d="M16.75 13.75v6M13.75 16.75h6"/></svg>'

const MOTION_ATTRIBUTE = 'data-dsh-style-plus-motion'
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)'

/** Style Plus publishes its resolved preference; otherwise follow the system. */
function motionReduced(): boolean {
  if (typeof document !== 'undefined') {
    const attr = document.body.getAttribute(MOTION_ATTRIBUTE)
    if (attr === 'reduced') return true
    if (attr === 'full') return false
  }
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(REDUCED_MOTION).matches
    : false
}

function subscribeMotion(notify: () => void) {
  const media = window.matchMedia?.(REDUCED_MOTION)
  const observer = new MutationObserver(notify)
  observer.observe(document.body, { attributes: true, attributeFilter: [MOTION_ATTRIBUTE] })
  media?.addEventListener('change', notify)
  return () => {
    observer.disconnect()
    media?.removeEventListener('change', notify)
  }
}

/**
 * Keep the host's scrolling column at a constant width and start every tab at
 * the top of its own content: a section whose scrollbar appears only on long
 * tabs would otherwise shift the page sideways, and a preserved scroll offset
 * would land the next tab half way down.
 * @param active - the tab now open.
 * @returns the ref the page attaches to its root.
 */
function useStableScroller(active: Tab) {
  const page = useRef<HTMLDivElement | null>(null)
  const scroller = useRef<HTMLElement | null>(null)
  useEffect(() => {
    let node = page.current?.parentElement ?? null
    while (node !== null && node !== document.body) {
      const { overflowY } = getComputedStyle(node)
      if (overflowY === 'auto' || overflowY === 'scroll') break
      node = node.parentElement
    }
    if (node === null || node === document.body) return
    const previous = node.style.scrollbarGutter
    node.style.scrollbarGutter = 'stable'
    scroller.current = node
    return () => {
      node.style.scrollbarGutter = previous
      scroller.current = null
    }
  }, [])
  useEffect(() => {
    if (scroller.current !== null) scroller.current.scrollTop = 0
  }, [active])
  return page
}

interface TabBoundaryProps {
  readonly resetKey: string
  readonly fallbackLabel: string
  readonly retryLabel: string
  readonly children: ReactNode
}

interface TabBoundaryState {
  readonly error: Error | null
}

/** Isolate render failures inside an individual settings tab so the whole section never disappears. */
class SettingsTabErrorBoundary extends Component<TabBoundaryProps, TabBoundaryState> {
  override state: TabBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): TabBoundaryState {
    return { error }
  }

  override componentDidUpdate(prevProps: TabBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error !== null) {
      this.setState({ error: null })
    }
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Captured in state for inline recovery; never let a tab error unmount the settings section.
  }

  override render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <div className={css.notice} role="alert" data-tone="error">
          <span className={css.noticeText}>
            {this.props.fallbackLabel}
            {this.state.error.message ? ` (${this.state.error.message})` : ''}
          </span>
          <button type="button" className={css.retry} onClick={() => { this.setState({ error: null }) }}>
            {this.props.retryLabel}
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

/**
 * Render persistent settings panels; changing tabs never discards prompt drafts.
 * @param props Locale and the same catalog and quota loaders used by the conversation selector.
 * @returns The tab strip and the open tab's settings panel.
 */
export function HarnessSettingsPage({
  t,
  close,
  renderSlot,
  loadExtensions,
  resolveLocalizedText,
  subscribePluginEvents,
  openPlugins,
  openPluginBundle,
  extensionSettings,
  renderExtensionSettings,
  loadModels,
  loadQuota,
  loadRuntime,
  loadDshModels,
  subscribeReviewCatalog,
  subscribeNativeCatalog,
  updateStore,
}: Props) {
  const openPluginsWithClose = openPlugins
    ? () => { close?.(); openPlugins() }
    : undefined
  const openPluginBundleWithClose = openPluginBundle
    ? (packageName: string) => { close?.(); openPluginBundle(packageName) }
    : undefined
  const resolvedRenderExtensionSettings = renderExtensionSettings ?? (
    renderSlot
      ? (entryKey: string, owner: TogetherExtensionSettingsOwnerProps) =>
        renderSlot(TOGETHER_EXTENSION_SETTINGS_SLOT, owner, { entryKey })
      : undefined
  )
  const id = useId()
  const [active, setActive] = useState<Tab>('general')
  const pendingDirection = useRef<PageDirection | null>(null)
  const reduced = useSyncExternalStore(subscribeMotion, motionReduced, () => true)
  const model = useHarnessSettings()
  const updateState = useSyncExternalStore(
    updateStore ? updateStore.subscribe : NOOP_UPDATE_SUBSCRIBE,
    updateStore ? updateStore.getSnapshot : () => EMPTY_UPDATE_STATE,
    () => EMPTY_UPDATE_STATE,
  )
  const extensionUpdateCount = updateState.availableUpdates.filter(item => item.id !== 'together').length
  const page = useStableScroller(active)
  const tabWrapRef = useRef<HTMLDivElement | null>(null)
  const indicatorRef = useRef<HTMLSpanElement | null>(null)
  const pagesRef = useRef<HTMLDivElement | null>(null)
  const leavingRef = useRef<HTMLDivElement | null>(null)
  const leaveTimerRef = useRef<number | null>(null)

  useLayoutEffect(() => {
    const holder = leavingRef.current
    return () => {
      if (leaveTimerRef.current !== null) window.clearTimeout(leaveTimerRef.current)
      leaveTimerRef.current = null
      holder?.replaceChildren()
    }
  }, [reduced, model.loading])

  // Position the sliding accent underline beneath the active tab button.
  useLayoutEffect(() => {
    const wrap = tabWrapRef.current
    const bar = indicatorRef.current
    if (wrap === null || bar === null) return
    const place = (instant: boolean) => {
      const selected = wrap.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      if (selected === null) {
        bar.style.opacity = '0'
        return
      }
      const wrapBox = wrap.getBoundingClientRect()
      const tabBox = selected.getBoundingClientRect()
      if (tabBox.width === 0) return
      const barWidth = Math.max(22, Math.min(40, Math.round(tabBox.width * 0.52)))
      const x = Math.round((tabBox.left - wrapBox.left + wrap.scrollLeft + (tabBox.width - barWidth) / 2) * 100) / 100
      const y = Math.round((tabBox.bottom - wrapBox.top - 2.5) * 100) / 100
      if (instant) bar.setAttribute('data-instant', '')
      bar.style.setProperty('--tab-bar-x', `${x}px`)
      bar.style.setProperty('--tab-bar-y', `${y}px`)
      bar.style.setProperty('--tab-bar-w', `${barWidth}px`)
      bar.style.opacity = '1'
      if (instant) {
        // Force a layout commit before lifting instant suppression so subsequent moves glide.
        void bar.offsetWidth
        bar.removeAttribute('data-instant')
      }
    }
    const isInitial = !bar.hasAttribute('data-ready')
    place(isInitial)
    bar.setAttribute('data-ready', '')
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => place(false))
    observer.observe(wrap)
    return () => observer.disconnect()
  }, [active])

  const findPanel = (tab: Tab): HTMLElement | null => {
    const targetId = `${id}-${tab}-panel`
    const container = pagesRef.current
    if (container === null) return null
    for (let i = 0; i < container.children.length; i += 1) {
      const child = container.children[i]
      if (child instanceof HTMLElement && child.id === targetId) return child
    }
    return null
  }

  // Replay the incoming slide animation on the newly active panel without unmounting drafts.
  useLayoutEffect(() => {
    const enterDir = pendingDirection.current
    pendingDirection.current = null
    if (enterDir === null || reduced) return
    const activePanel = findPanel(active)
    if (activePanel === null) return
    activePanel.removeAttribute('data-page-enter')
    void activePanel.offsetWidth
    activePanel.setAttribute('data-page-enter', enterDir)
    const timer = window.setTimeout(() => {
      activePanel.removeAttribute('data-page-enter')
    }, PAGE_TRANSITION_MS + 40)
    return () => {
      window.clearTimeout(timer)
      activePanel.removeAttribute('data-page-enter')
    }
  }, [active, reduced, id])

  const pickTab = (next: Tab) => {
    if (next === active) return
    const direction: PageDirection = TABS.indexOf(next) > TABS.indexOf(active) ? 'forward' : 'back'
    const currentPanel = findPanel(active)
    const holder = leavingRef.current
    if (currentPanel !== null && holder !== null && !reduced) {
      if (leaveTimerRef.current !== null) window.clearTimeout(leaveTimerRef.current)
      const still = currentPanel.cloneNode(true) as HTMLElement
      still.removeAttribute('id')
      still.removeAttribute('role')
      still.removeAttribute('hidden')
      still.removeAttribute('data-page-enter')
      still.setAttribute('aria-hidden', 'true')
      still.setAttribute('inert', '')
      still.setAttribute('data-page-leave', direction)
      holder.replaceChildren(still)
      leaveTimerRef.current = window.setTimeout(() => {
        still.remove()
        leaveTimerRef.current = null
      }, PAGE_TRANSITION_MS + 20)
    }
    pendingDirection.current = reduced ? null : direction
    setActive(next)
  }

  const marks = {
    general: <IconSlidersTwoOutlineRegular size={16} />,
    tools: <Mark svg={GLYPH_RELAY} />,
    team: <Mark svg={GLYPH_MEMBER} />,
    cost: <Mark svg={GLYPH_COST} />,
    extensions: <Mark svg={GLYPH_EXTENSIONS} />,
    approvals: <Mark svg={GLYPH_SHIELD} />,
  }
  const tabLabel = (value: Tab) => value === 'tools'
    ? t('settings.tab.toolsAndPrompts')
    : t(`settings.tab.${value}`)
  const tabOf = (value: Tab): SegmentedTab<Tab> => ({
    value,
    label: (
      <span className={css.tabLabel}>
        <span className={css.tabIcon} aria-hidden>
          {marks[value]}
          {value === 'extensions' && extensionUpdateCount > 0 && (
            <span className={css.tabBadge} data-tab-update-badge="extensions">{extensionUpdateCount}</span>
          )}
        </span>
        <span className={css.tabText}>{tabLabel(value)}</span>
      </span>
    ),
    id: `${id}-${value}-tab`,
    panelId: `${id}-${value}-panel`,
  })
  const items = [tabOf('general'), tabOf('tools'), tabOf('team'), tabOf('approvals'), tabOf('cost'), tabOf('extensions')] as
    readonly [SegmentedTab<Tab>, ...SegmentedTab<Tab>[]]
  const dismissGithubStar = () => {
    void fetch(BRIDGE_SETTINGS_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...clientLocaleHeaders() },
      body: JSON.stringify({ githubStarClicked: true }),
      keepalive: true,
    }).catch(() => {})
  }
  return (
    <div className={css.page} ref={page} data-reduced-motion={reduced || undefined}>
      <PluginActions
        t={t}
        {...(loadExtensions && { loadExtensions })}
        {...(subscribePluginEvents && { subscribePluginEvents })}
        githubStarClicked={model.settings.githubStarClicked}
        settingsLoaded={!model.loading}
        onGithubStarClick={dismissGithubStar}
        onTogetherUpdated={version => { updateStore?.markItemUpdated('dsh-harness-together', version) }}
        updateStore={updateStore}
        saveStatus={<SaveStatus t={t} onRetry={model.retry}
          state={model.error === 'save' ? 'failed' : model.saving ? 'saving' : model.saved ? 'saved' : 'idle'} />}
      />
      <div className={css.tabStripWrap} ref={tabWrapRef}>
        <SegmentedTabs className={css.tabStrip} items={items} value={active} onChange={pickTab} label={t('perm.nav')} />
        <span className={css.tabIndicator} ref={indicatorRef} aria-hidden="true" />
      </div>
      {model.error === 'team-conflict' && <div className={css.notice} role="alert">{t('team.conflict')}</div>}
      {model.error === 'load' ? (
        <div className={css.notice} role="alert" data-tone="error">
          <span className={css.noticeText}>{t('settings.loadError')}</span>
          <button type="button" className={css.retry} onClick={model.reload}>{t('settings.retry')}</button>
        </div>
      ) : null}
      {model.loading ? <div className={css.loading}><span className={css.spinner} role="status" aria-label={t('settings.loading')} /></div> : (
        <SettingsTabErrorBoundary resetKey={active} fallbackLabel={t('settings.loadError')} retryLabel={t('settings.retry')}>
        <div className={css.pages} ref={pagesRef}>
          <div className={css.leaving} ref={leavingRef} aria-hidden="true" />
          {active === 'extensions' && <div role="tabpanel" className={css.panel}
            id={`${id}-extensions-panel`} aria-labelledby={`${id}-extensions-tab`}>
            <ExtensionsPanel
              t={t}
              expEnabled={experiments(model.settings).expEnabled}
              {...(updateStore && { updateStore })}
              {...(loadExtensions && { loadExtensions })}
              {...(subscribePluginEvents && { subscribePluginEvents })}
              {...(openPluginsWithClose && { openPlugins: openPluginsWithClose })}
              {...(openPluginBundleWithClose && { openPluginBundle: openPluginBundleWithClose })}
              {...(extensionSettings && { extensionSettings })}
              {...(resolvedRenderExtensionSettings && { renderExtensionSettings: resolvedRenderExtensionSettings })}
              {...(close && { closeSettings: close })}
            />
          </div>}
          <div role="tabpanel" className={css.panel} hidden={active !== 'general'}
            id={`${id}-general-panel`} aria-labelledby={`${id}-general-tab`}>
            <HarnessManagePanel t={t} model={model} active={active === 'general'} loadModels={loadModels}
              loadQuota={loadQuota} loadRuntime={loadRuntime} loadDshModels={loadDshModels} subscribeNativeCatalog={subscribeNativeCatalog}>
              <HarnessAppearancePanel t={t} model={model} />
              <ToolSummaryPanel t={t} subscribeCatalog={subscribeReviewCatalog} />
              <HandoffSettingsSection t={t} model={model} active={active === 'general'} />
              <section className={rows.sectionGroup} aria-label={t('settings.advanced.title')}>
                <div className={rows.sectionHeader}>
                  <div>
                    <h3 className={rows.sectionTitle}>{t('settings.advanced.title')}</h3>
                    <p className={rows.sectionSub}>{t('settings.advanced.subtitle')}</p>
                  </div>
                </div>
                <div className={rows.sectionCard}>
                  <div className={rows.row}>
                    <div className={rows.rowText}>
                      <span className={rows.rowTitle}>{t('settings.autoUpdate.title')}</span>
                      <span className={rows.rowDesc}>{t('settings.autoUpdate.detail')}</span>
                    </div>
                    <div className={css.autoUpdateControls}>
                      {updateStore && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={updateState.checking}
                          onClick={() => {
                            updateStore.openCenter({
                              tab: extensionUpdateCount > 0 ? 'extensions' : 'together',
                              manualCheck: true,
                            })
                          }}
                        >
                          {updateState.checking ? t('settings.plugin.checking') : t('settings.autoUpdate.checkNow')}
                        </Button>
                      )}
                      <Switch
                        checked={model.settings.autoCheckUpdates !== false}
                        disabled={model.error === 'load'}
                        label={t('settings.autoUpdate.title')}
                        onChange={autoCheckUpdates => {
                          updateStore?.setAutoCheckEnabled(autoCheckUpdates)
                          model.save({ autoCheckUpdates })
                        }}
                      />
                    </div>
                  </div>
                  <ExperimentalSettings t={t} model={model} />
                  <div className={rows.row}>
                    <div className={rows.rowText}>
                      <span className={rows.rowTitle}>{t('settings.debug.title')}</span>
                      <span className={rows.rowDesc}>{t('settings.debug.detail')}</span>
                    </div>
                    <Switch checked={model.settings.debugOutgoingInstructions === true}
                      disabled={model.error === 'load'} label={t('settings.debug.title')}
                      onChange={debugOutgoingInstructions => { model.save({ debugOutgoingInstructions }) }} />
                  </div>
                </div>
              </section>
            </HarnessManagePanel>
          </div>
          <div role="tabpanel" className={css.panel} hidden={active !== 'tools'}
            id={`${id}-tools-panel`} aria-labelledby={`${id}-tools-tab`}>
            <ToolsAndPromptsPanel
              t={t}
              model={model}
              active={active === 'tools'}
              {...(loadExtensions && { loadExtensions })}
              {...(resolveLocalizedText && { resolveLocalizedText })}
            />
          </div>
          <div role="tabpanel" className={css.panel} hidden={active !== 'approvals'}
            id={`${id}-approvals-panel`} aria-labelledby={`${id}-approvals-tab`}>
            <AutoApprovePanel t={t} subscribeCatalog={subscribeReviewCatalog} />
          </div>
          <div role="tabpanel" className={css.panel} hidden={active !== 'cost'}
            id={`${id}-cost-panel`} aria-labelledby={`${id}-cost-tab`}>
            <CostControlPanel t={t} active={active === 'cost'} />
          </div>
          <div role="tabpanel" className={css.panel} hidden={active !== 'team'}
            id={`${id}-team-panel`} aria-labelledby={`${id}-team-tab`}>
            <TeamMembersPanel t={t} model={model} loadModels={loadModels} loadDshModels={loadDshModels}
              subscribeDshCatalog={subscribeReviewCatalog} subscribeNativeCatalog={subscribeNativeCatalog} />
          </div>
        </div>
        </SettingsTabErrorBoundary>
      )}
    </div>
  )
}
