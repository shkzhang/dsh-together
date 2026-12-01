/** Tabbed Harness settings on one row anatomy and the host's own controls. */
import { useEffect, useId, useRef, useState } from 'react'
import { IconSettingsOutlineRegular, IconSlidersTwoOutlineRegular, SegmentedTabs, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SegmentedTab } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { HarnessQuotaLoader } from './HarnessQuota.tsx'
import { HarnessAppearancePanel } from './HarnessAppearancePanel.tsx'
import { HarnessManagePanel, type HarnessModelLoader, type HarnessRuntimeLoader } from './HarnessManagePanel.tsx'
import { SystemPromptsPanel } from './SystemPromptsPanel.tsx'
import { HandoffPanel } from './HandoffPanel.tsx'
import { AutoApprovePanel, type AutoApprovePanelProps } from './AutoApprovePanel.tsx'
import { TeamMembersPanel, type DshModelCatalogLoader } from './TeamMembersPanel.tsx'
import type { SubscribeNativeCatalog } from './model-catalog-events.ts'
import { GLYPH_MEMBER, GLYPH_RELAY, GLYPH_SHIELD } from './glyphs.ts'
import { Mark } from './Mark.tsx'
import { SaveStatus } from './SaveStatus.tsx'
import { useHarnessSettings } from './settingsState.ts'
import css from './HarnessSettings.module.css'
import rows from './SettingsRows.module.css'

interface Props extends PropsLocale<'federatedHarness'> {
  readonly loadModels: HarnessModelLoader
  readonly loadQuota: HarnessQuotaLoader
  readonly loadRuntime: HarnessRuntimeLoader
  readonly loadDshModels: DshModelCatalogLoader
  readonly subscribeReviewCatalog?: AutoApprovePanelProps['subscribeCatalog']
  readonly subscribeNativeCatalog?: SubscribeNativeCatalog
}

const TABS = ['general', 'prompts', 'tools', 'team', 'approvals'] as const
type Tab = typeof TABS[number]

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

/**
 * Render persistent settings panels; changing tabs never discards prompt drafts.
 * @param props Locale and the same catalog and quota loaders used by the conversation selector.
 * @returns The tab strip and the open tab's settings panel.
 */
export function HarnessSettingsPage({ t, loadModels, loadQuota, loadRuntime, loadDshModels, subscribeReviewCatalog, subscribeNativeCatalog }: Props) {
  const id = useId()
  const [active, setActive] = useState<Tab>('general')
  const model = useHarnessSettings()
  const page = useStableScroller(active)
  const marks = {
    general: <IconSettingsOutlineRegular size={14} />,
    prompts: <IconSlidersTwoOutlineRegular size={14} />,
    tools: <Mark svg={GLYPH_RELAY} />,
    team: <Mark svg={GLYPH_MEMBER} />,
    approvals: <Mark svg={GLYPH_SHIELD} />,
  }
  const tabOf = (value: Tab): SegmentedTab<Tab> => ({
    value,
    label: <span className={css.tabLabel}><span className={css.tabIcon} aria-hidden>{marks[value]}</span>{t(`settings.tab.${value}`)}</span>,
    id: `${id}-${value}-tab`,
    panelId: `${id}-${value}-panel`,
  })
  const items = [tabOf('general'), tabOf('prompts'), tabOf('tools'), tabOf('team'), tabOf('approvals')] as
    readonly [SegmentedTab<Tab>, ...SegmentedTab<Tab>[]]
  return (
    <div className={css.page} ref={page}>
      <header className={css.header}>
        <h2 className={css.heading}>{t('settings.title')}</h2>
        <SaveStatus t={t} onRetry={model.retry}
          state={model.error === 'save' ? 'failed' : model.saving ? 'saving' : model.saved ? 'saved' : 'idle'} />
      </header>
      <SegmentedTabs className={css.tabStrip} items={items} value={active} onChange={setActive} label={t('perm.nav')} />
      {model.error === 'team-conflict' && <div className={css.notice} role="alert">{t('team.conflict')}</div>}
      {model.error === 'load' ? (
        <div className={css.notice} role="alert" data-tone="error">
          <span className={css.noticeText}>{t('settings.loadError')}</span>
          <button type="button" className={css.retry} onClick={model.reload}>{t('settings.retry')}</button>
        </div>
      ) : null}
      {model.loading ? <div className={css.loading}><span className={css.spinner} role="status" aria-label={t('settings.loading')} /></div> : (
        <div className={css.pages}>
          <div role="tabpanel" className={css.panel} hidden={active !== 'general'}
            id={`${id}-general-panel`} aria-labelledby={`${id}-general-tab`}>
            <HarnessManagePanel t={t} model={model} active={active === 'general'} loadModels={loadModels}
              loadQuota={loadQuota} loadRuntime={loadRuntime} loadDshModels={loadDshModels} subscribeNativeCatalog={subscribeNativeCatalog} />
            <HarnessAppearancePanel t={t} model={model} />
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
          <div role="tabpanel" className={css.panel} hidden={active !== 'prompts'}
            id={`${id}-prompts-panel`} aria-labelledby={`${id}-prompts-tab`}>
            <SystemPromptsPanel t={t} model={model} />
          </div>
          <div role="tabpanel" className={css.panel} hidden={active !== 'tools'}
            id={`${id}-tools-panel`} aria-labelledby={`${id}-tools-tab`}>
            <HandoffPanel t={t} model={model} />
          </div>
          <div role="tabpanel" className={css.panel} hidden={active !== 'approvals'}
            id={`${id}-approvals-panel`} aria-labelledby={`${id}-approvals-tab`}>
            <AutoApprovePanel t={t} subscribeCatalog={subscribeReviewCatalog} />
          </div>
          <div role="tabpanel" className={css.panel} hidden={active !== 'team'}
            id={`${id}-team-panel`} aria-labelledby={`${id}-team-tab`}>
            <TeamMembersPanel t={t} model={model} loadModels={loadModels} loadDshModels={loadDshModels}
              subscribeDshCatalog={subscribeReviewCatalog} subscribeNativeCatalog={subscribeNativeCatalog} />
          </div>
        </div>
      )}
    </div>
  )
}
