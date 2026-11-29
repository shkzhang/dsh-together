/** Visual choices shared by all routed conversations. */
import type { ReactNode } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { resolveAppearance } from '../appearance.ts'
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
    <Options title={t('appearance.runAnimation')} value={value.runAnimation} disabled={disabled}
      options={(['bounce', 'spin', 'breathe'] as const).map(id => ({
        id, name: t(`appearance.${id}`), preview: <span className={css.logo} dangerouslySetInnerHTML={{ __html: harnessRunMark('codex', 'sibling', id) }} />,
      }))}
      select={runAnimation => { model.save({ appearance: { runAnimation } }) }} />
  </section>
}
