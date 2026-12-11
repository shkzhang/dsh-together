/** Visual choices shared by all routed conversations. */
import type { ReactNode } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { MODEL_INSIGHT_LAYOUTS, resolveAppearance } from '../appearance.ts'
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
  return <section className={rows.rows} aria-label={t('appearance.title')}>
    <div className={rows.row}>
      <span className={rows.rowText}><span className={rows.rowTitle}>{t('appearance.showQuota')}</span></span>
      <Switch checked={value.showQuota} disabled={disabled} label={t('appearance.showQuota')}
        onChange={showQuota => { model.save({ appearance: { showQuota } }) }} />
    </div>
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
  </section>
}
