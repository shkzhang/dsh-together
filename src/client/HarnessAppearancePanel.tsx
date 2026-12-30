/** Visual choices shared by all routed conversations. */
import type { ReactNode } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { MODEL_INSIGHT_LAYOUTS, PICKER_STYLES, resolveAppearance } from '../appearance.ts'
import type { FederatedHarnessKey } from './locales.ts'
import { QuotaGraphic, type QuotaStyle } from './HarnessQuota.tsx'
import { harnessRunMark } from './RunMark.tsx'
import type { HarnessSettingsModel } from './settingsState.ts'
import rows from './SettingsRows.module.css'
import css from './HarnessAppearancePanel.module.css'

type Translate = (key: FederatedHarnessKey) => string

function Options<T extends string>({ title, value, options, disabled, select }: {
  readonly title: string; readonly value: T; readonly disabled: boolean
  readonly options: readonly { readonly id: T; readonly name: string; readonly preview: ReactNode }[]
  readonly select: (value: T) => void
}) {
  return <div className={`${rows.row} ${css.optionGroup}`} role="group" aria-label={title}>
    <span className={rows.rowTitle}>{title}</span>
    <div className={css.options}>
      {options.map(option => <button key={option.id} type="button" className={css.option} disabled={disabled}
        aria-label={option.name} aria-pressed={value === option.id} onClick={() => { select(option.id) }}>
        <span className={css.preview} aria-hidden="true">{option.preview}</span>
        <span>{option.name}</span>
      </button>)}
    </div>
  </div>
}

function QuotaPreview({ style }: { readonly style: QuotaStyle }) {
  return <span className={css.quotaPreview}>
    <QuotaGraphic percent={72} style={style} /><QuotaGraphic percent={43} style={style} />
  </span>
}

function LayoutPreview({ layout }: { readonly layout: 'stacked' | 'sidebar' }) {
  return <span className={css.layout} data-preview-layout={layout}>
    <span className={css.layoutHarnesses}><i /><i /><i /></span>
    <span className={css.layoutModels}><i /><i /><i /></span>
  </span>
}

function PickerStylePreview({ style }: { readonly style: typeof PICKER_STYLES[number] }) {
  return <svg viewBox="0 0 56 36" width="56" height="36" aria-hidden="true" className={css.insightPreview} data-preview-style={style}>
    <rect x="0.5" y="0.5" width="55" height="35" rx="5" className={css.previewFrame} />
    {style === 'standard' ? <>
      <rect x="5" y="5" width="46" height="12" rx="3" className={css.previewRow} />
      <path d="M9 9.5h18" className={css.previewFocus} />
      <path d="M9 13.5h12" className={css.previewInk} />
      <circle cx="42" cy="13.5" r="1.4" className={css.previewDot} />
      <circle cx="46" cy="13.5" r="1.4" className={css.previewFocus} />
      <path d="M9 23h16" className={css.previewInk} />
      <path d="M9 27h10" className={css.previewInk} />
      <circle cx="42" cy="27" r="1.4" className={css.previewDot} />
      <circle cx="46" cy="27" r="1.4" className={css.previewDot} />
    </> : <>
      <rect x="5" y="4.5" width="46" height="6.5" rx="2" className={css.previewRow} />
      <path d="M9 7.8h17" className={css.previewFocus} />
      <circle cx="44" cy="7.8" r="1.3" className={css.previewFocus} />
      <path d="M9 15.2h20" className={css.previewInk} />
      <circle cx="44" cy="15.2" r="1.3" className={css.previewDot} />
      <path d="M9 22.2h15" className={css.previewInk} />
      <circle cx="44" cy="22.2" r="1.3" className={css.previewDot} />
      <path d="M9 29.2h18" className={css.previewInk} />
      <circle cx="44" cy="29.2" r="1.3" className={css.previewDot} />
    </>}
  </svg>
}

function InsightLayoutPreview({ layout }: { readonly layout: typeof MODEL_INSIGHT_LAYOUTS[number] }) {
  return <svg viewBox="0 0 56 36" width="56" height="36" aria-hidden="true" className={css.insightPreview}>
    <rect x="0.5" y="0.5" width="55" height="35" rx="5" className={css.previewFrame} />
    <path d="M7 8h14" className={css.previewInk} />
    <rect x="35" y="5.5" width="14" height="5" rx="2.5" className={css.previewDot} />
    {layout === 'columns' ? <>
      <path d="M7 30h42M11 29v-7m8 7V16m16 13v-9m8 9v-5" className={css.previewInk} />
      <path d="M27 29V19" className={css.previewFocus} />
    </> : layout === 'scale' ? <>
      <path d="M9 16h30M9 28h20" className={css.previewInk} />
      <path d="M9 22h24" className={css.previewFocus} />
    </> : <>
      <path d="M8 16h3m4 0h18m6 0h9M8 28h3m4 0h15m9 0h9" className={css.previewInk} />
      <rect x="6" y="19.5" width="44" height="5" rx="2" className={css.previewRow} />
      <path d="M8 22h3m4 0h20m4 0h9" className={css.previewFocus} />
    </>}
  </svg>
}

/** @param props - Settings writer and labels. @returns The general appearance controls. */
export function HarnessAppearancePanel({ model, t }: { readonly model: HarnessSettingsModel; readonly t: Translate }) {
  const value = resolveAppearance(model.settings.appearance)
  const disabled = model.loading || model.error === 'load'
  return <section className={rows.sectionGroup} aria-label={t('appearance.title')}>
    <div className={rows.sectionHeader}>
      <div>
        <h3 className={rows.sectionTitle}>{t('appearance.title')}</h3>
        <p className={rows.sectionSub}>{t('appearance.subtitle')}</p>
      </div>
    </div>
    <div className={rows.sectionCard}>
      <div className={rows.row}>
        <span className={rows.rowText}><span className={rows.rowTitle}>{t('appearance.showQuota')}</span></span>
        <Switch checked={value.showQuota} disabled={disabled} label={t('appearance.showQuota')}
          onChange={showQuota => { model.save({ appearance: { showQuota } }) }} />
      </div>
      <Options title={t('appearance.quotaPosition')} value={value.quotaPosition} disabled={disabled || !value.showQuota}
        options={(['footer', 'card'] as const).map(id => ({ id, name: t(id === 'footer' ? 'appearance.quotaFooter' : 'appearance.quotaCard'),
          preview: <svg viewBox="0 0 56 36" width="56" height="36" fill="none" stroke="currentColor">
            <rect x="3" y="3" width="30" height="30" rx="4" opacity=".55" />
            <path d="M8 10h18M8 16h14M4 22h28" opacity=".4" />
            {id === 'card' && <rect x="36" y="4" width="18" height="20" rx="3" opacity=".65" />}
            <path d={id === 'footer' ? 'M9 27h12' : 'M40 18h10'} strokeWidth="3" strokeLinecap="round" />
          </svg> }))}
        select={quotaPosition => { model.save({ appearance: { quotaPosition } }) }} />
      <Options title={t('appearance.quotaStyle')} value={value.quotaStyle} disabled={disabled}
        options={(['sector', 'bar'] as const).map(id => ({ id, name: t(`appearance.${id}`), preview: <QuotaPreview style={id} /> }))}
        select={quotaStyle => { model.save({ appearance: { quotaStyle } }) }} />
      <div className={rows.row}>
        <span className={rows.rowText}>
          <span className={rows.rowTitle}>{t('appearance.refreshOnQuotaHover')}</span>
          <span className={rows.rowDesc}>{t('appearance.refreshOnQuotaHoverDetail')}</span>
        </span>
        <Switch checked={value.refreshOnQuotaHover} disabled={disabled || !value.showQuota}
          label={t('appearance.refreshOnQuotaHover')}
          onChange={refreshOnQuotaHover => { model.save({ appearance: { refreshOnQuotaHover } }) }} />
      </div>
      <Options title={t('appearance.pickerLayout')} value={value.pickerLayout} disabled={disabled}
        options={(['sidebar', 'stacked'] as const).map(id => ({ id, name: t(`appearance.${id}`), preview: <LayoutPreview layout={id} /> }))}
        select={pickerLayout => { model.save({ appearance: { pickerLayout } }) }} />
      <Options title={t('appearance.pickerStyle')} value={value.pickerStyle} disabled={disabled}
        options={PICKER_STYLES.map(id => ({ id, name: t(`appearance.${id}`), preview: <PickerStylePreview style={id} /> }))}
        select={pickerStyle => { model.save({ appearance: { pickerStyle } }) }} />
      <div className={rows.row}>
        <span className={rows.rowText}><span className={rows.rowTitle}>{t('appearance.showModelInsights')}</span></span>
        <Switch checked={value.showModelInsights} disabled={disabled} label={t('appearance.showModelInsights')}
          onChange={showModelInsights => { model.save({ appearance: { showModelInsights } }) }} />
      </div>
      <Options title={t('appearance.modelInsightLayout')} value={value.modelInsightLayout} disabled={disabled || !value.showModelInsights}
        options={MODEL_INSIGHT_LAYOUTS.map(id => ({ id, name: t(`insight.layout.${id}`), preview: <InsightLayoutPreview layout={id} /> }))}
        select={modelInsightLayout => { model.save({ appearance: { modelInsightLayout } }) }} />
      <Options title={t('appearance.runAnimation')} value={value.runAnimation} disabled={disabled}
        options={(['bounce', 'spin', 'breathe'] as const).map(id => ({
          id, name: t(`appearance.${id}`), preview: <span className={css.logo} dangerouslySetInnerHTML={{ __html: harnessRunMark('codex', 'sibling', id) }} />,
        }))}
        select={runAnimation => { model.save({ appearance: { runAnimation } }) }} />
    </div>
  </section>
}
