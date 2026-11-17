/** Per-Harness enablement, native model defaults, and new-conversation memory. */
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ExternalHarnessId, HarnessModelInfo } from '../contracts.ts'
import type { FederatedModelsResult } from '../invocations.ts'
import { harnessIcon } from './icons.ts'
import { Mark } from './Mark.tsx'
import type { HarnessSettingsModel } from './settingsState.ts'
import css from './SettingsRows.module.css'

/** The same native model loader used by the conversation selector. */
export type HarnessModelLoader = (harness: string, refresh: boolean) => Promise<FederatedModelsResult>

interface Props extends PropsLocale<'federatedHarness'> {
  readonly model: HarnessSettingsModel
  readonly loadModels: HarnessModelLoader
}

const HARNESSES: readonly ExternalHarnessId[] = ['codex', 'claude', 'zcode']

interface ModelState {
  readonly models: readonly HarnessModelInfo[]
  readonly loading: boolean
  readonly failed: boolean
}

/**
 * Render defaults from native Harness catalogs, never the reviewer catalog.
 * @param props Locale, confirmed settings, and the mounted model service.
 * @returns The Harness management controls.
 */
export function HarnessManagePanel({ t, model, loadModels }: Props) {
  const [catalogs, setCatalogs] = useState<Partial<Record<ExternalHarnessId, ModelState>>>({})
  const mounted = useRef(false)
  const { settings } = model
  const disabled = model.loading || model.saving || model.error === 'load'

  const load = useCallback(async (id: ExternalHarnessId, refresh: boolean) => {
    setCatalogs(current => ({ ...current, [id]: { models: current[id]?.models ?? [], loading: true, failed: false } }))
    try {
      const result = await loadModels(id, refresh)
      if (!result.ok) throw new Error(result.error ?? 'model catalog unavailable')
      if (mounted.current) setCatalogs(current => ({ ...current, [id]: { models: result.models ?? [], loading: false, failed: false } }))
    } catch (failure: unknown) {
      // A failed read retains the usable catalog and any configured model.
      if (mounted.current) setCatalogs(current => ({ ...current, [id]: { models: current[id]?.models ?? [], loading: false, failed: true } }))
    }
  }, [loadModels])

  useEffect(() => {
    mounted.current = true
    for (const id of HARNESSES) void load(id, false)
    return () => { mounted.current = false }
  }, [load])

  return (
    <section className={css.rows} aria-label={t('manage.heading')}>
      <div className={css.group}>{t('manage.heading')}</div>
      {HARNESSES.map(id => {
        const enabled = settings.disabled?.[id] !== true
        const selected = settings.defaults?.[id]?.model ?? ''
        const catalog = catalogs[id]
        const models = [...new Map((catalog?.models ?? []).map(item => [item.id, item])).values()]
        return (
          <Fragment key={id}>
            <div className={css.row}>
              <div className={css.rowText}>
                <span className={css.rowTitle}>
                  <Mark svg={harnessIcon(id)} className={css.mark} />
                  {t(`harness.${id}`)}
                </span>
              </div>
              <Switch checked={enabled} disabled={disabled} label={t(`harness.${id}`)}
                onChange={value => { void model.save({ disabled: { [id]: !value } }) }} />
            </div>
            <div className={`${css.row} ${css.rowSub}`}>
              <div className={css.rowText}>
                <span className={css.rowTitle}>{t('manage.defaultModel')}</span>
              </div>
              <div className={css.rowControl}>
                <select id={`federated-default-${id}`} className={`${css.plate} ${css.select}`} value={selected}
                  aria-label={`${t(`harness.${id}`)} ${t('manage.defaultModel')}`}
                  disabled={disabled} onChange={event => {
                    const next = { ...settings.defaults?.[id] }
                    if (event.target.value === '') delete next.model
                    else next.model = event.target.value
                    void model.save({ defaults: { [id]: next } })
                  }}>
                  <option value="">{t('manage.modelNative')}</option>
                  {models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                  {selected !== '' && !models.some(item => item.id === selected)
                    ? <option value={selected}>{selected}</option> : null}
                </select>
              </div>
            </div>
            {catalog?.failed === true ? (
              <div className={css.actions} role="status">
                <span className={`${css.status} ${css.statusError}`}>{t('manage.modelsError')}</span>
                <button type="button" className={css.textButton} disabled={catalog.loading}
                  onClick={() => { void load(id, true) }}>{t('settings.retry')}</button>
              </div>
            ) : null}
          </Fragment>
        )
      })}
      <div className={css.group}>{t('manage.memory.title')}</div>
      <div className={css.row}>
        <div className={css.rowText}>
          <span className={css.rowTitle}>{t('manage.memory.rowTitle')}</span>
        </div>
        <Switch checked={settings.rememberSelection !== false} disabled={disabled}
          label={t('manage.memory.rowTitle')}
          onChange={value => { void model.save({ rememberSelection: value }) }} />
      </div>
    </section>
  )
}
