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
    <path d="M7 7h17M7 11h11" className={css.previewInk} />
    {layout === 'columns' ? <>
      <path d="M7 30h18m6 0h18M9 28v-8m11 8V17m13 11v-9m12 9v-7" className={css.previewInk} />
      <path d="M14 28V16m25 12V22" className={css.previewFocus} />
    </> : layout === 'scale' ? <>
      <path d="M8 18h40M9 25h31M9 29h21" className={css.previewInk} />
      <circle cx="15" cy="18" r="1.5" className={css.previewDot} />
      <circle cx="43" cy="18" r="1.5" className={css.previewDot} />
      <circle cx="30" cy="18" r="2.25" className={css.previewFocus} />
    </> : <>
      <path d="M8 17h40M8 22h8m4 0h12m5 0h9M8 30h8m4 0h9m8 0h7" className={css.previewInk} />
      <path d="M8 26h8m4 0h13m4 0h7" className={css.previewFocus} />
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
    <Options title={t('appearance.pickerLayout')} value={value.pickerLayout} disabled={disabled}
      options={(['stacked', 'sidebar'] as const).map(id => ({ id, name: t(`appearance.${id}`), preview: <LayoutPreview layout={id} /> }))}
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
