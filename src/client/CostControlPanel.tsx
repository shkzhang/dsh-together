/**
 * Opt-in budget control, unified usage overview, per-engine billing policy,
 * and adaptive Prompt Cache lifetime panel inside Together settings.
 * @module dsh-federated-harness/client/CostControlPanel
 */
import { useCallback, useEffect, useState, type KeyboardEvent } from 'react'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { HarnessId } from '../contracts.ts'
import type {
  BillingMode,
  ChannelCostStatus,
  CostControlPatch,
  DisplayCurrency,
  HarnessCostPolicy,
  HarnessCostStatus,
  SpendLimits,
  TogetherCostControlSnapshot,
} from '../cost-control.ts'
import { HARNESS_IDS } from '../harness-ids.ts'
import { COST_CONTROL_ROUTE, DEFAULT_USD_TO_CNY_RATE, DESKTOP_RUNTIME_PATH_HEADER, isDesktopRuntimeEditor } from '../invocations.ts'
import {
  cacheHitRateTone,
  formatCacheHitRate,
  formatObservedFloor,
  hasVerifiedLowerBound,
} from './cache-ttl-format.ts'
import { GLYPH_CHEVRON } from './glyphs.ts'
import { harnessIcon } from './icons.ts'
import { Mark } from './Mark.tsx'
import rows from './SettingsRows.module.css'
import css from './CostControlPanel.module.css'

/** Browser event fired when the cache countdown reminder toggle or TTL stats change. */
export const CACHE_REMINDER_CHANGED = 'dsh-federated-harness:cache-reminder-changed'

interface Props extends PropsLocale<'federatedHarness'> {
  readonly active: boolean
}

type ConfirmAction = 'reset-today' | 'reset-all' | 'reset-cache' | null

const CORE_HARNESSES = new Set<HarnessId>(['dsh', 'codex', 'claude', 'zcode'])
/** ACP engines whose upstream CLI does not currently emit per-turn token breakdowns. */
const NO_TOKEN_TELEMETRY_HARNESSES = new Set<HarnessId>(['cursor', 'kimi'])

function commitOnEnter(event: KeyboardEvent<HTMLInputElement>): void {
  if (event.key === 'Enter') event.currentTarget.blur()
}

type ActiveCurrency = 'CNY' | 'USD'

function resolveActiveCurrency(
  preference: DisplayCurrency | undefined,
  localeCode: string,
): ActiveCurrency {
  if (preference === 'CNY' || preference === 'USD') return preference
  return localeCode === 'zh' ? 'CNY' : 'USD'
}

function currencySymbol(currency: ActiveCurrency): string {
  return currency === 'CNY' ? '¥' : '$'
}

function fmtMoney(usdValue: number, currency: ActiveCurrency, usdToCnyRate: number): string {
  const symbol = currencySymbol(currency)
  const value = currency === 'CNY' ? usdValue * usdToCnyRate : usdValue
  if (value >= 10) return `${symbol}${value.toFixed(2)}`
  if (value >= 0.01) return `${symbol}${value.toFixed(3)}`
  if (value === 0) return `${symbol}0.00`
  return `${symbol}${value.toFixed(4)}`
}

function formatLimitInputValue(
  usdValue: number | undefined,
  currency: ActiveCurrency,
  usdToCnyRate: number,
): string {
  if (usdValue === undefined) return ''
  if (currency === 'USD') return String(usdValue)
  return String(Math.round(usdValue * usdToCnyRate * 100) / 100)
}

function parseLimitInputToUsd(
  text: string,
  currentUsd: number | undefined,
  currency: ActiveCurrency,
  usdToCnyRate: number,
): { readonly changed: boolean; readonly nextUsd: number | undefined } {
  const trimmed = text.trim()
  if (!trimmed) {
    return { changed: currentUsd !== undefined, nextUsd: undefined }
  }
  const parsed = parsePositiveNumber(trimmed)
  if (parsed === undefined) {
    return { changed: false, nextUsd: currentUsd }
  }
  const initialDisplay = formatLimitInputValue(currentUsd, currency, usdToCnyRate)
  if (initialDisplay !== '' && Math.abs(parsed - Number(initialDisplay)) < 1e-9) {
    return { changed: false, nextUsd: currentUsd }
  }
  const nextUsd = currency === 'CNY'
    ? Math.round((parsed / usdToCnyRate) * 10_000) / 10_000
    : parsed
  if (currentUsd !== undefined && Math.abs(nextUsd - currentUsd) < 1e-9) {
    return { changed: false, nextUsd: currentUsd }
  }
  return { changed: true, nextUsd }
}

function formatRateTime(epochMs: number): string {
  const d = new Date(epochMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function fmtTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`
  return String(tokens)
}

function parsePositiveNumber(text: string): number | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const num = Number(trimmed)
  return Number.isFinite(num) && num > 0 ? num : undefined
}

function parseNonNegativeNumber(text: string): number | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const num = Number(trimmed)
  return Number.isFinite(num) && num >= 0 ? num : undefined
}

function postHeaders(): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(typeof window !== 'undefined' && isDesktopRuntimeEditor(window.location)
      ? { [DESKTOP_RUNTIME_PATH_HEADER]: '1' }
      : {}),
  }
}

function formatStatusSummary(
  status: Pick<HarnessCostStatus, 'effectiveMode' | 'officialQuota' | 'spend'>,
  t: Props['t'],
  currency: ActiveCurrency,
  usdToCnyRate: number,
): string {
  if (status.effectiveMode === 'unlimited') return t('cost.summary.unlimited')
  if (status.effectiveMode === 'official_quota') {
    const quota = status.officialQuota
    if (!quota?.available) return t('cost.summary.quotaPending')
    if (quota.windows.length === 0) return t('cost.summary.quotaHealthy')
    return quota.windows.slice(0, 2).map(w => {
      const base = t('cost.summary.windowLeft', {
        label: w.label,
        percent: String(Math.round(w.remainingPercent)),
      })
      if (w.nearReset) return `${base} · ${t('cost.summary.nearReset')}`
      if (w.burnRate !== undefined && w.burnRate >= 1.35) return `${base} (${w.burnRate.toFixed(1)}×)`
      return base
    }).join(' · ')
  }
  const spend = status.spend
  if (spend.totalTokens === 0 && spend.totalUsd === 0) return t('cost.summary.noSpend')
  if (spend.totalUsd === 0 && spend.totalTokens > 0) {
    return t('cost.summary.unpricedOnly', { tokens: fmtTokens(spend.totalTokens) })
  }
  return t('cost.summary.apiSpend', {
    today: fmtMoney(spend.dailyUsd, currency, usdToCnyRate),
    month: fmtMoney(spend.monthlyUsd, currency, usdToCnyRate),
  })
}

function formatEngineSummary(
  status: HarnessCostStatus,
  t: Props['t'],
  currency: ActiveCurrency,
  usdToCnyRate: number,
): string {
  const channels = status.channels ?? []
  if (channels.length > 1) {
    return channels.map(ch => `${ch.label}: ${t(`cost.mode.${ch.effectiveMode}`)}`).join(' · ')
  }
  const primary = channels[0] ?? status
  const base = formatStatusSummary(primary, t, currency, usdToCnyRate)
  const mulSuffix = channels[0] && channels[0].effectiveMode === 'api_spend' && channels[0].effectiveMultiplier !== 1
    ? ` · ${channels[0].effectiveMultiplier}×`
    : ''
  return `${t(`cost.mode.${primary.effectiveMode}`)} · ${base}${mulSuffix}`
}

/**
 * Render budget controls, unified usage totals, per-engine billing policies,
 * and adaptive prompt cache lifetime observations.
 */
export function CostControlPanel({ t, active }: Props) {
  const [snapshot, setSnapshot] = useState<TogetherCostControlSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [syncingFx, setSyncingFx] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<HarnessId | null>(null)
  const [selectedChannelByHarness, setSelectedChannelByHarness] = useState<Partial<Record<HarnessId, string>>>({})
  const [showAllEngines, setShowAllEngines] = useState(false)
  const [confirming, setConfirming] = useState<ConfirmAction>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const response = await fetch(COST_CONTROL_ROUTE)
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      const data = await response.json() as TogetherCostControlSnapshot
      setSnapshot(data)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    void load()
  }, [active, load])

  const patch = useCallback(async (body: CostControlPatch) => {
    setSaving(true)
    if (body.syncExchangeRate === true) setSyncingFx(true)
    setError(null)
    try {
      const response = await fetch(COST_CONTROL_ROUTE, {
        method: 'POST',
        headers: postHeaders(),
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new Error(text || `HTTP ${String(response.status)}`)
      }
      const updated = await response.json() as TogetherCostControlSnapshot
      setSnapshot(updated)
      setConfirming(null)
      if (
        typeof window !== 'undefined'
        && (body.cacheReminderEnabled !== undefined || body.resetCacheTtl !== undefined)
      ) {
        window.dispatchEvent(new CustomEvent(CACHE_REMINDER_CHANGED, {
          detail: { enabled: updated.settings.cacheReminderEnabled === true },
        }))
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
      if (body.syncExchangeRate === true) setSyncingFx(false)
    }
  }, [])

  if (!active && !snapshot) return null
  if (loading && !snapshot) {
    return (
      <div className={css.spinnerWrap}>
        <span className={css.spinner} role="status" aria-label={t('cost.loading')} />
      </div>
    )
  }
  if (!snapshot) {
    return (
      <div className={css.errorBar} role="alert">
        <span className={css.errorText}>{error ? `${t('cost.loadError')}（${error}）` : t('cost.loadError')}</span>
        <Button type="button" size="sm" variant="outline" onClick={() => void load()}>{t('settings.retry')}</Button>
      </div>
    )
  }

  const activeCurrency = resolveActiveCurrency(snapshot.settings.displayCurrency, t('locale.code'))
  const usdToCnyRate = snapshot.settings.usdToCnyRate ?? DEFAULT_USD_TO_CNY_RATE
  const moneySymbol = currencySymbol(activeCurrency)
  const formatAmount = (usdValue: number) => fmtMoney(usdValue, activeCurrency, usdToCnyRate)
  const rateMetaLabel = snapshot.settings.usdToCnyRate === undefined
    ? t('cost.currency.rateDefault')
    : snapshot.settings.usdToCnySource === 'manual'
      ? t('cost.currency.rateManual')
      : snapshot.settings.usdToCnyUpdatedAt !== undefined
        ? t('cost.currency.rateSynced', { time: formatRateTime(snapshot.settings.usdToCnyUpdatedAt) })
        : undefined
  const currencyKey = `${activeCurrency}-${String(usdToCnyRate)}`

  const globalLimits = snapshot.settings.globalLimits ?? {}
  const updateGlobalLimits = (next: SpendLimits) => {
    const clean: SpendLimits = {
      ...(next.dailyUsd !== undefined ? { dailyUsd: next.dailyUsd } : {}),
      ...(next.monthlyUsd !== undefined ? { monthlyUsd: next.monthlyUsd } : {}),
      ...(next.totalUsd !== undefined ? { totalUsd: next.totalUsd } : {}),
      ...(next.softWarnRatio !== undefined ? { softWarnRatio: next.softWarnRatio } : {}),
      ...(next.hardAction !== undefined ? { hardAction: next.hardAction } : {}),
    }
    const empty = Object.keys(clean).length === 0
    void patch({ globalLimits: empty ? null : clean })
  }

  const updateHarnessPolicy = (harness: HarnessId, next: HarnessCostPolicy) => {
    void patch({ harnesses: { [harness]: next } })
  }

  const updateChannelPolicy = (channelKey: string, next: HarnessCostPolicy | null) => {
    void patch({ channels: { [channelKey]: next } })
  }

  const primaryHarnesses = HARNESS_IDS.filter(id => {
    const status = snapshot.harnesses[id]
    return CORE_HARNESSES.has(id)
      || snapshot.settings.harnesses[id] !== undefined
      || (status?.spend.totalTokens ?? 0) > 0
      || status?.officialQuota?.available === true
      || (status?.channels?.some(ch => ch.source === 'cc-switch' || ch.source === 'zcode-config') ?? false)
  })
  const hiddenCount = HARNESS_IDS.length - primaryHarnesses.length
  const visibleHarnesses = showAllEngines ? HARNESS_IDS : primaryHarnesses

  return (
    <div className={rows.sectionStack}>
      {error && (
        <div className={css.errorBar} role="alert">
          <span className={css.errorText}>{error}</span>
          <button type="button" className={rows.textButton} onClick={() => void load()}>{t('settings.retry')}</button>
        </div>
      )}

      {/* 1. Master switch */}
      <section className={rows.sectionGroup} aria-label={t('cost.enable.title')}>
        <div className={rows.sectionCard}>
          <div className={rows.row}>
            <div className={rows.rowText}>
              <span className={rows.rowTitle}>
                {t('cost.enable.title')}
                <span className={css.modePill} data-active={snapshot.enabled}>
                  {snapshot.enabled ? t('cost.state.active') : t('cost.state.passive')}
                </span>
              </span>
              <span className={rows.rowDesc}>{t('cost.enable.detail')}</span>
            </div>
            <div className={rows.rowControl}>
              <Switch
                checked={snapshot.enabled}
                disabled={saving}
                label={t('cost.enable.title')}
                onChange={enabled => void patch({ enabled })}
              />
            </div>
          </div>
        </div>
      </section>

      {/* 2. Unified spend & global limits */}
      <section className={rows.sectionGroup} aria-label={t('cost.unified.title')}>
        <div className={rows.sectionHeader}>
          <div>
            <h3 className={rows.sectionTitle}>{t('cost.unified.title')}</h3>
            <p className={rows.sectionSub}>{t('cost.unified.detail')}</p>
          </div>
          <div className={css.headerActions}>
            <button type="button" className={rows.textButton} disabled={saving || loading} onClick={() => void load()}>
              {t('extensions.refresh')}
            </button>
            {confirming === 'reset-today' ? (
              <>
                <button type="button" className={`${rows.textButton} ${css.dangerAction}`} disabled={saving}
                  onClick={() => void patch({ resetSpend: 'today' })}>
                  {t('cost.reset.confirmToday')}
                </button>
                <button type="button" className={rows.textButton} disabled={saving} onClick={() => setConfirming(null)}>
                  {t('extensions.cancel')}
                </button>
              </>
            ) : (
              <button type="button" className={rows.textButton} disabled={saving}
                onClick={() => setConfirming('reset-today')}>
                {t('cost.reset.today')}
              </button>
            )}
            {confirming === 'reset-all' ? (
              <>
                <button type="button" className={`${rows.textButton} ${css.dangerAction}`} disabled={saving}
                  onClick={() => void patch({ resetSpend: 'all' })}>
                  {t('cost.reset.confirmAll')}
                </button>
                <button type="button" className={rows.textButton} disabled={saving} onClick={() => setConfirming(null)}>
                  {t('extensions.cancel')}
                </button>
              </>
            ) : (
              <button type="button" className={rows.textButton} disabled={saving}
                onClick={() => setConfirming('reset-all')}>
                {t('cost.reset.all')}
              </button>
            )}
          </div>
        </div>

        <div className={css.currencyBar}>
          <div className={css.currencyGroup}>
            <span className={css.currencyLabel}>{t('cost.currency.label')}</span>
            <select
              className={`${rows.plate} ${css.currencySelect}`}
              aria-label={t('cost.currency.label')}
              value={snapshot.settings.displayCurrency ?? 'auto'}
              disabled={saving}
              onChange={e => void patch({ displayCurrency: e.currentTarget.value as DisplayCurrency })}
            >
              <option value="auto">{t('cost.currency.auto')}</option>
              <option value="CNY">{t('cost.currency.cny')}</option>
              <option value="USD">{t('cost.currency.usd')}</option>
            </select>
          </div>
          {activeCurrency === 'CNY' && (
            <div className={css.currencyGroup}>
              <span className={css.currencyLabel}>{t('cost.currency.rateLabel')}</span>
              <span className={css.rateInputWrap}>
                <input
                  type="number"
                  min="0.1"
                  max="100"
                  step="0.01"
                  aria-label={t('cost.currency.rateLabel')}
                  className={`${rows.plate} ${css.rateInput}`}
                  defaultValue={usdToCnyRate}
                  key={`fx-${String(snapshot.settings.usdToCnyRate ?? DEFAULT_USD_TO_CNY_RATE)}-${String(snapshot.settings.usdToCnyUpdatedAt ?? 0)}`}
                  onKeyDown={commitOnEnter}
                  onBlur={e => {
                    const raw = e.currentTarget.value.trim()
                    if (!raw) {
                      if (snapshot.settings.usdToCnyRate !== undefined) {
                        void patch({ usdToCnyRate: null })
                      }
                      return
                    }
                    const val = parsePositiveNumber(raw)
                    if (val === undefined || val < 0.1 || val > 100) return
                    const rounded = Math.round(val * 10_000) / 10_000
                    if (Math.abs(rounded - usdToCnyRate) > 1e-6) {
                      void patch({ usdToCnyRate: rounded })
                    }
                  }}
                />
                <span className={css.rateUnit} aria-hidden="true">CNY</span>
              </span>
              <button
                type="button"
                className={rows.textButton}
                disabled={saving}
                onClick={() => void patch({ syncExchangeRate: true })}
              >
                {syncingFx ? t('cost.currency.syncing') : t('cost.currency.sync')}
              </button>
              {rateMetaLabel && (
                <span className={css.rateMeta} title={snapshot.settings.usdToCnySource}>
                  {rateMetaLabel}
                </span>
              )}
            </div>
          )}
        </div>

        <div className={css.summaryGrid}>
          <div className={css.metricCard}>
            <span className={css.metricLabel}>{t('cost.spend.today')}</span>
            <span className={css.metricValue}>{formatAmount(snapshot.globalSpend.dailyUsd)}</span>
            <span className={css.metricSub}>{fmtTokens(snapshot.globalSpend.dailyTokens)} tokens</span>
          </div>
          <div className={css.metricCard}>
            <span className={css.metricLabel}>{t('cost.spend.month')}</span>
            <span className={css.metricValue}>{formatAmount(snapshot.globalSpend.monthlyUsd)}</span>
            <span className={css.metricSub}>{fmtTokens(snapshot.globalSpend.monthlyTokens)} tokens</span>
          </div>
          <div className={css.metricCard}>
            <span className={css.metricLabel}>{t('cost.spend.total')}</span>
            <span className={css.metricValue}>{formatAmount(snapshot.globalSpend.totalUsd)}</span>
            <span className={css.metricSub}>
              {(snapshot.globalSpend.byOrigin.automatedUsd ?? snapshot.globalSpend.byOrigin.orbitUsd) > 0
                ? t('cost.spend.split', {
                  user: formatAmount(snapshot.globalSpend.byOrigin.userUsd),
                  auto: formatAmount(snapshot.globalSpend.byOrigin.automatedUsd ?? snapshot.globalSpend.byOrigin.orbitUsd),
                })
                : `${fmtTokens(snapshot.globalSpend.totalTokens)} tokens`}
            </span>
          </div>
        </div>

        {(snapshot.globalSpend.unpricedTokens ?? 0) > 0 && (
          <p className={css.noticeNote}>
            {t('cost.spend.unpricedNote', { tokens: fmtTokens(snapshot.globalSpend.unpricedTokens) })}
          </p>
        )}

        <div className={rows.sectionCardBody}>
          <div className={rows.sectionHeader}>
            <span className={rows.sectionTitle}>{t('cost.globalLimits.title')}</span>
            <span className={rows.sectionSub}>{t('cost.globalLimits.hint')}</span>
          </div>
          <div className={css.formGrid}>
            <label className={css.field}>
              <span className={css.fieldLabel}>{t('cost.limit.daily')}</span>
              <span className={css.inputWrap}>
                <span className={css.inputPrefix} aria-hidden="true">{moneySymbol}</span>
                <input
                  type="number"
                  min="0"
                  step={activeCurrency === 'CNY' ? '1' : '0.5'}
                  className={`${rows.plate} ${css.inputWithPrefix}`}
                  placeholder={t('cost.limit.unset')}
                  defaultValue={formatLimitInputValue(globalLimits.dailyUsd, activeCurrency, usdToCnyRate)}
                  key={`g-d-${currencyKey}-${String(globalLimits.dailyUsd ?? '')}`}
                  onKeyDown={commitOnEnter}
                  onBlur={e => {
                    const { changed, nextUsd } = parseLimitInputToUsd(
                      e.currentTarget.value,
                      globalLimits.dailyUsd,
                      activeCurrency,
                      usdToCnyRate,
                    )
                    if (changed) {
                      const { dailyUsd: _, ...rest } = globalLimits
                      updateGlobalLimits(nextUsd !== undefined ? { ...rest, dailyUsd: nextUsd } : rest)
                    }
                  }}
                />
              </span>
            </label>
            <label className={css.field}>
              <span className={css.fieldLabel}>{t('cost.limit.monthly')}</span>
              <span className={css.inputWrap}>
                <span className={css.inputPrefix} aria-hidden="true">{moneySymbol}</span>
                <input
                  type="number"
                  min="0"
                  step={activeCurrency === 'CNY' ? '10' : '5'}
                  className={`${rows.plate} ${css.inputWithPrefix}`}
                  placeholder={t('cost.limit.unset')}
                  defaultValue={formatLimitInputValue(globalLimits.monthlyUsd, activeCurrency, usdToCnyRate)}
                  key={`g-m-${currencyKey}-${String(globalLimits.monthlyUsd ?? '')}`}
                  onKeyDown={commitOnEnter}
                  onBlur={e => {
                    const { changed, nextUsd } = parseLimitInputToUsd(
                      e.currentTarget.value,
                      globalLimits.monthlyUsd,
                      activeCurrency,
                      usdToCnyRate,
                    )
                    if (changed) {
                      const { monthlyUsd: _, ...rest } = globalLimits
                      updateGlobalLimits(nextUsd !== undefined ? { ...rest, monthlyUsd: nextUsd } : rest)
                    }
                  }}
                />
              </span>
            </label>
            <label className={css.field}>
              <span className={css.fieldLabel}>{t('cost.limit.total')}</span>
              <span className={css.inputWrap}>
                <span className={css.inputPrefix} aria-hidden="true">{moneySymbol}</span>
                <input
                  type="number"
                  min="0"
                  step={activeCurrency === 'CNY' ? '50' : '10'}
                  className={`${rows.plate} ${css.inputWithPrefix}`}
                  placeholder={t('cost.limit.unset')}
                  defaultValue={formatLimitInputValue(globalLimits.totalUsd, activeCurrency, usdToCnyRate)}
                  key={`g-t-${currencyKey}-${String(globalLimits.totalUsd ?? '')}`}
                  onKeyDown={commitOnEnter}
                  onBlur={e => {
                    const { changed, nextUsd } = parseLimitInputToUsd(
                      e.currentTarget.value,
                      globalLimits.totalUsd,
                      activeCurrency,
                      usdToCnyRate,
                    )
                    if (changed) {
                      const { totalUsd: _, ...rest } = globalLimits
                      updateGlobalLimits(nextUsd !== undefined ? { ...rest, totalUsd: nextUsd } : rest)
                    }
                  }}
                />
              </span>
            </label>
            <label className={css.field}>
              <span className={css.fieldLabel}>{t('cost.limit.hardAction')}</span>
              <select
                className={`${rows.plate} ${css.fullSelect}`}
                value={globalLimits.hardAction ?? 'downgrade'}
                disabled={saving}
                onChange={e => updateGlobalLimits({
                  ...globalLimits,
                  hardAction: e.currentTarget.value as 'downgrade' | 'block',
                })}
              >
                <option value="downgrade">{t('cost.hardAction.downgrade')}</option>
                <option value="block">{t('cost.hardAction.block')}</option>
              </select>
            </label>
          </div>
        </div>
      </section>

      {/* 3. Per-engine & per-channel billing policy */}
      <section className={rows.sectionGroup} aria-label={t('cost.harnesses.title')}>
        <div className={rows.sectionHeader}>
          <div>
            <h3 className={rows.sectionTitle}>{t('cost.harnesses.title')}</h3>
            <p className={rows.sectionSub}>{t('cost.harnesses.detail')}</p>
          </div>
          {snapshot.ccSwitchConnected && (
            <span className={css.ccSwitchPill}>{t('cost.harnesses.ccSwitchSynced')}</span>
          )}
        </div>

        <div className={css.engineList}>
          {visibleHarnesses.map(harness => {
            const status = snapshot.harnesses[harness]
            if (!status) return null
            const channels = status.channels ?? []
            const isMultiChannel = channels.length > 1
            const selectedKey = selectedChannelByHarness[harness]
            const activeTarget: ChannelCostStatus | undefined = isMultiChannel
              ? (channels.find(c => c.channelKey === selectedKey) ?? channels[0])
              : channels[0]

            const policyTargetKey = activeTarget?.channelKey
            const policy: HarnessCostPolicy = (policyTargetKey ? snapshot.settings.channels?.[policyTargetKey] : undefined)
              ?? snapshot.settings.harnesses[harness]
              ?? { billingMode: 'auto' }
            const updateTargetPolicy = (next: HarnessCostPolicy) => {
              if (policyTargetKey) updateChannelPolicy(policyTargetKey, next)
              else updateHarnessPolicy(harness, next)
            }

            const effective = activeTarget?.effectiveMode ?? status.effectiveMode
            const targetQuota = activeTarget?.officialQuota ?? status.officialQuota
            const targetApiSpend = activeTarget?.apiSpend ?? status.apiSpend
            const targetSpend = activeTarget?.spend ?? status.spend
            const targetPressure = activeTarget?.pressure ?? status.pressure
            const apiLimits = policy.apiSpend?.limits ?? {}
            const open = expanded === harness
            const summaryText = formatEngineSummary(status, t, activeCurrency, usdToCnyRate)
            const pressureLabel = status.budgetBlocked
              ? t('cost.pressure.blocked')
              : t(`cost.pressure.${status.pressure}`)
            const apiProgress = effective === 'api_spend' && targetApiSpend && targetApiSpend.maxRatio > 0
              ? Math.min(100, Math.round(targetApiSpend.maxRatio * 100))
              : 0
            const ccSwitchMul = activeTarget?.ccSwitchMultiplier
            const multiplierPlaceholder = ccSwitchMul !== undefined
              ? t('cost.api.multiplierFromCcSwitch', { mul: String(ccSwitchMul) })
              : t('cost.api.multiplierDefault')

            return (
              <div key={harness} className={css.engineItem} data-open={open}>
                <div className={css.engineHead}>
                  <button
                    type="button"
                    className={css.engineToggle}
                    aria-expanded={open}
                    onClick={() => setExpanded(open ? null : harness)}
                  >
                    <Mark svg={GLYPH_CHEVRON} className={css.chevron} />
                    <Mark svg={harnessIcon(harness)} className={rows.mark} />
                    <span className={css.engineMeta}>
                      <span className={css.engineTitleRow}>
                        <span className={css.engineName}>{t(`harness.${harness}`)}</span>
                        {isMultiChannel ? (
                          <span className={css.channelTag}>
                            {t('cost.harnesses.channelCount', { count: String(channels.length) })}
                          </span>
                        ) : activeTarget && (activeTarget.source !== 'default' || !activeTarget.isOfficial) ? (
                          <span
                            className={css.channelTag}
                            data-official={activeTarget.isOfficial}
                            title={activeTarget.label}
                          >
                            {activeTarget.label}
                          </span>
                        ) : null}
                        <span className={css.pressurePill} data-pressure={status.budgetBlocked ? 'exhausted' : status.pressure}>
                          {pressureLabel}
                        </span>
                      </span>
                      <span className={css.engineSummary}>{summaryText}</span>
                    </span>
                  </button>
                  {isMultiChannel ? (
                    <span className={css.perChannelHint}>{t('cost.harnesses.perChannelHint')}</span>
                  ) : (
                    <select
                      className={`${rows.plate} ${css.modeSelect}`}
                      aria-label={`${t(`harness.${harness}`)} · ${t('cost.harnesses.modeLabel')}`}
                      value={policy.billingMode}
                      disabled={saving}
                      onChange={e => updateTargetPolicy({
                        ...policy,
                        billingMode: e.currentTarget.value as BillingMode,
                      })}
                    >
                      <option value="auto">{t('cost.mode.auto')}</option>
                      <option value="official_quota">{t('cost.mode.official_quota')}</option>
                      <option value="api_spend">{t('cost.mode.api_spend')}</option>
                      <option value="unlimited">{t('cost.mode.unlimited')}</option>
                    </select>
                  )}
                </div>

                {open && (
                  <div className={css.engineBody}>
                    {isMultiChannel && activeTarget && (
                      <>
                        <div className={css.channelTabs} role="tablist" aria-label={t('cost.harnesses.perChannelHint')}>
                          {channels.map(ch => {
                            const selected = ch.channelKey === activeTarget.channelKey
                            return (
                              <button
                                key={ch.channelKey}
                                type="button"
                                role="tab"
                                aria-selected={selected}
                                className={css.channelTab}
                                data-selected={selected}
                                onClick={() => setSelectedChannelByHarness(prev => ({ ...prev, [harness]: ch.channelKey }))}
                              >
                                <span>{ch.label}</span>
                                <span className={css.channelTag} data-official={ch.isOfficial}>
                                  {ch.isOfficial ? t('cost.harnesses.channelOfficial') : t('cost.harnesses.channelCustom')}
                                </span>
                              </button>
                            )
                          })}
                        </div>
                        <div className={css.channelHeaderBar}>
                          <span className={css.channelHeaderMeta}>
                            <span>{activeTarget.label}</span>
                            <span className={css.pressurePill} data-pressure={activeTarget.budgetBlocked ? 'exhausted' : activeTarget.pressure}>
                              {activeTarget.budgetBlocked ? t('cost.pressure.blocked') : t(`cost.pressure.${activeTarget.pressure}`)}
                            </span>
                            <span className={css.mutedText}>{formatStatusSummary(activeTarget, t, activeCurrency, usdToCnyRate)}</span>
                          </span>
                          <select
                            className={`${rows.plate} ${css.modeSelect}`}
                            aria-label={`${activeTarget.label} · ${t('cost.harnesses.modeLabel')}`}
                            value={policy.billingMode}
                            disabled={saving}
                            onChange={e => updateTargetPolicy({
                              ...policy,
                              billingMode: e.currentTarget.value as BillingMode,
                            })}
                          >
                            <option value="auto">{t('cost.mode.auto')}</option>
                            <option value="official_quota">{t('cost.mode.official_quota')}</option>
                            <option value="api_spend">{t('cost.mode.api_spend')}</option>
                            <option value="unlimited">{t('cost.mode.unlimited')}</option>
                          </select>
                        </div>
                      </>
                    )}

                    {targetSpend.totalTokens > 0 && (
                      <p className={css.engineMetaNote}>
                        {(targetSpend.unpricedTokens ?? 0) > 0
                          ? t('cost.engine.tokenStats', {
                            tokens: fmtTokens(targetSpend.totalTokens),
                            unpriced: fmtTokens(targetSpend.unpricedTokens),
                          })
                          : t('cost.engine.tokenStatsPriced', {
                            tokens: fmtTokens(targetSpend.totalTokens),
                            total: formatAmount(targetSpend.totalUsd),
                          })}
                      </p>
                    )}
                    {NO_TOKEN_TELEMETRY_HARNESSES.has(harness) && targetSpend.totalTokens === 0 && (
                      <p className={css.engineMetaNote}>{t('cost.engine.noTokenTelemetry')}</p>
                    )}
                    {effective === 'unlimited' && (
                      <p className={css.unlimitedHint}>{t('cost.mode.unlimitedHint')}</p>
                    )}

                    {effective === 'official_quota' && (
                      <>
                        {targetQuota && targetQuota.windows.length > 0 && (
                          <div className={css.quotaWindows}>
                            {targetQuota.windows.map(w => (
                              <div key={w.label} className={css.quotaWindow}>
                                <div className={css.quotaWindowHead}>
                                  <span>{w.label}</span>
                                  <span>{t('cost.summary.leftOnly', { percent: String(Math.round(w.remainingPercent)) })}</span>
                                </div>
                                <div className={css.progressTrack}>
                                  <div
                                    className={css.progressFill}
                                    data-pressure={w.pressure}
                                    style={{ width: `${String(Math.min(100, Math.round(w.usedPercent)))}%` }}
                                  />
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                        <div className={css.formGrid}>
                          <label className={css.field}>
                            <span className={css.fieldLabel}>{t('cost.quota.reserve')}</span>
                            <span className={css.inputWrap}>
                              <input
                                type="number"
                                min="0"
                                max="95"
                                step="1"
                                className={`${rows.plate} ${css.inputWithSuffix}`}
                                defaultValue={policy.officialQuota?.reservePercent ?? 10}
                                key={`${policyTargetKey ?? harness}-res-${String(policy.officialQuota?.reservePercent ?? 10)}`}
                                onKeyDown={commitOnEnter}
                                onBlur={e => {
                                  const val = parseNonNegativeNumber(e.currentTarget.value)
                                  const current = policy.officialQuota?.reservePercent ?? 10
                                  if (val !== undefined && val <= 95 && val !== current) {
                                    updateTargetPolicy({
                                      ...policy,
                                      officialQuota: { ...policy.officialQuota, reservePercent: val },
                                    })
                                  }
                                }}
                              />
                              <span className={css.inputSuffix} aria-hidden="true">%</span>
                            </span>
                          </label>
                          <label className={css.field}>
                            <span className={css.fieldLabel}>{t('cost.quota.customDays')}</span>
                            <input
                              type="number"
                              min="0.1"
                              max="366"
                              step="1"
                              className={`${rows.plate} ${css.fullSelect}`}
                              placeholder={t('cost.limit.unset')}
                              defaultValue={policy.officialQuota?.customWindowDays ?? ''}
                              key={`${policyTargetKey ?? harness}-days-${String(policy.officialQuota?.customWindowDays ?? '')}`}
                              onKeyDown={commitOnEnter}
                              onBlur={e => {
                                const val = parsePositiveNumber(e.currentTarget.value)
                                if (val !== policy.officialQuota?.customWindowDays) {
                                  const { customWindowDays: _, ...rest } = policy.officialQuota ?? {}
                                  updateTargetPolicy({
                                    ...policy,
                                    officialQuota: val !== undefined ? { ...rest, customWindowDays: val } : rest,
                                  })
                                }
                              }}
                            />
                          </label>
                          <label className={css.field}>
                            <span className={css.fieldLabel}>{t('cost.quota.hardAction')}</span>
                            <select
                              className={`${rows.plate} ${css.fullSelect}`}
                              value={policy.officialQuota?.hardAction ?? 'downgrade'}
                              disabled={saving}
                              onChange={e => updateTargetPolicy({
                                ...policy,
                                officialQuota: {
                                  ...policy.officialQuota,
                                  hardAction: e.currentTarget.value as 'downgrade' | 'block',
                                },
                              })}
                            >
                              <option value="downgrade">{t('cost.hardAction.downgrade')}</option>
                              <option value="block">{t('cost.hardAction.block')}</option>
                            </select>
                          </label>
                          <div className={css.field}>
                            <span className={css.fieldLabel}>{t('cost.quota.pacing')}</span>
                            <div className={css.switchField}>
                              <span className={css.switchFieldLabel}>
                                {(policy.officialQuota?.pacing ?? true) ? t('effort.on') : t('effort.off')}
                              </span>
                              <Switch
                                checked={policy.officialQuota?.pacing ?? true}
                                disabled={saving}
                                label={t('cost.quota.pacing')}
                                onChange={pacing => updateTargetPolicy({
                                  ...policy,
                                  officialQuota: { ...policy.officialQuota, pacing },
                                })}
                              />
                            </div>
                          </div>
                        </div>
                      </>
                    )}

                    {effective === 'api_spend' && (
                      <>
                        {apiProgress > 0 && (
                          <div className={css.progressTrack}>
                            <div
                              className={css.progressFill}
                              data-pressure={targetPressure}
                              style={{ width: `${String(apiProgress)}%` }}
                            />
                          </div>
                        )}
                        <div className={css.formGrid}>
                          <label className={css.field}>
                            <span className={css.fieldLabel}>{t('cost.api.multiplier')}</span>
                            <span className={css.inputWrap}>
                              <input
                                type="number"
                                min="0"
                                max="100"
                                step="0.1"
                                className={`${rows.plate} ${css.inputWithSuffix}`}
                                placeholder={multiplierPlaceholder}
                                defaultValue={policy.apiSpend?.priceMultiplier ?? ''}
                                key={`${policyTargetKey ?? harness}-mul-${String(policy.apiSpend?.priceMultiplier ?? '')}-${String(ccSwitchMul ?? '')}`}
                                onKeyDown={commitOnEnter}
                                onBlur={e => {
                                  const raw = e.currentTarget.value.trim()
                                  const val = raw === '' ? undefined : parseNonNegativeNumber(raw)
                                  if (raw !== '' && val === undefined) return
                                  if (val !== policy.apiSpend?.priceMultiplier) {
                                    const { priceMultiplier: _, ...restApi } = policy.apiSpend ?? {}
                                    updateTargetPolicy({
                                      ...policy,
                                      apiSpend: val !== undefined ? { ...restApi, priceMultiplier: val } : restApi,
                                    })
                                  }
                                }}
                              />
                              <span className={css.inputSuffix} aria-hidden="true">×</span>
                            </span>
                          </label>
                          <label className={css.field}>
                            <span className={css.fieldLabel}>{t('cost.limit.daily')}</span>
                            <span className={css.inputWrap}>
                              <span className={css.inputPrefix} aria-hidden="true">{moneySymbol}</span>
                              <input
                                type="number"
                                min="0"
                                step={activeCurrency === 'CNY' ? '1' : '0.5'}
                                className={`${rows.plate} ${css.inputWithPrefix}`}
                                placeholder={t('cost.limit.unset')}
                                defaultValue={formatLimitInputValue(apiLimits.dailyUsd, activeCurrency, usdToCnyRate)}
                                key={`${policyTargetKey ?? harness}-d-${currencyKey}-${String(apiLimits.dailyUsd ?? '')}`}
                                onKeyDown={commitOnEnter}
                                onBlur={e => {
                                  const { changed, nextUsd } = parseLimitInputToUsd(
                                    e.currentTarget.value,
                                    apiLimits.dailyUsd,
                                    activeCurrency,
                                    usdToCnyRate,
                                  )
                                  if (changed) {
                                    const { dailyUsd: _, ...rest } = apiLimits
                                    updateTargetPolicy({
                                      ...policy,
                                      apiSpend: {
                                        ...policy.apiSpend,
                                        limits: nextUsd !== undefined ? { ...rest, dailyUsd: nextUsd } : rest,
                                      },
                                    })
                                  }
                                }}
                              />
                            </span>
                          </label>
                          <label className={css.field}>
                            <span className={css.fieldLabel}>{t('cost.limit.monthly')}</span>
                            <span className={css.inputWrap}>
                              <span className={css.inputPrefix} aria-hidden="true">{moneySymbol}</span>
                              <input
                                type="number"
                                min="0"
                                step={activeCurrency === 'CNY' ? '10' : '5'}
                                className={`${rows.plate} ${css.inputWithPrefix}`}
                                placeholder={t('cost.limit.unset')}
                                defaultValue={formatLimitInputValue(apiLimits.monthlyUsd, activeCurrency, usdToCnyRate)}
                                key={`${policyTargetKey ?? harness}-m-${currencyKey}-${String(apiLimits.monthlyUsd ?? '')}`}
                                onKeyDown={commitOnEnter}
                                onBlur={e => {
                                  const { changed, nextUsd } = parseLimitInputToUsd(
                                    e.currentTarget.value,
                                    apiLimits.monthlyUsd,
                                    activeCurrency,
                                    usdToCnyRate,
                                  )
                                  if (changed) {
                                    const { monthlyUsd: _, ...rest } = apiLimits
                                    updateTargetPolicy({
                                      ...policy,
                                      apiSpend: {
                                        ...policy.apiSpend,
                                        limits: nextUsd !== undefined ? { ...rest, monthlyUsd: nextUsd } : rest,
                                      },
                                    })
                                  }
                                }}
                              />
                            </span>
                          </label>
                          <label className={css.field}>
                            <span className={css.fieldLabel}>{t('cost.limit.total')}</span>
                            <span className={css.inputWrap}>
                              <span className={css.inputPrefix} aria-hidden="true">{moneySymbol}</span>
                              <input
                                type="number"
                                min="0"
                                step={activeCurrency === 'CNY' ? '50' : '10'}
                                className={`${rows.plate} ${css.inputWithPrefix}`}
                                placeholder={t('cost.limit.unset')}
                                defaultValue={formatLimitInputValue(apiLimits.totalUsd, activeCurrency, usdToCnyRate)}
                                key={`${policyTargetKey ?? harness}-t-${currencyKey}-${String(apiLimits.totalUsd ?? '')}`}
                                onKeyDown={commitOnEnter}
                                onBlur={e => {
                                  const { changed, nextUsd } = parseLimitInputToUsd(
                                    e.currentTarget.value,
                                    apiLimits.totalUsd,
                                    activeCurrency,
                                    usdToCnyRate,
                                  )
                                  if (changed) {
                                    const { totalUsd: _, ...rest } = apiLimits
                                    updateTargetPolicy({
                                      ...policy,
                                      apiSpend: {
                                        ...policy.apiSpend,
                                        limits: nextUsd !== undefined ? { ...rest, totalUsd: nextUsd } : rest,
                                      },
                                    })
                                  }
                                }}
                              />
                            </span>
                          </label>
                          <label className={css.field}>
                            <span className={css.fieldLabel}>{t('cost.limit.hardAction')}</span>
                            <select
                              className={`${rows.plate} ${css.fullSelect}`}
                              value={apiLimits.hardAction ?? 'downgrade'}
                              disabled={saving}
                              onChange={e => updateTargetPolicy({
                                ...policy,
                                apiSpend: {
                                  ...policy.apiSpend,
                                  limits: { ...apiLimits, hardAction: e.currentTarget.value as 'downgrade' | 'block' },
                                },
                              })}
                            >
                              <option value="downgrade">{t('cost.hardAction.downgrade')}</option>
                              <option value="block">{t('cost.hardAction.block')}</option>
                            </select>
                          </label>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        {hiddenCount > 0 && (
          <div className={css.listFooter}>
            <button type="button" className={rows.textButton} onClick={() => setShowAllEngines(v => !v)}>
              {showAllEngines
                ? t('cost.harnesses.showLess')
                : t('cost.harnesses.showMore', { count: String(hiddenCount) })}
            </button>
          </div>
        )}
      </section>

      {/* 4. Adaptive Prompt Cache TTL */}
      <section className={rows.sectionGroup} aria-label={t('cost.cacheTtl.title')}>
        <div className={rows.sectionHeader}>
          <div>
            <h3 className={rows.sectionTitle}>{t('cost.cacheTtl.title')}</h3>
            <p className={rows.sectionSub}>{t('cost.cacheTtl.detail')}</p>
          </div>
          {snapshot.cacheTtl.length > 0 && (
            <div className={css.headerActions}>
              {confirming === 'reset-cache' ? (
                <>
                  <button type="button" className={`${rows.textButton} ${css.dangerAction}`} disabled={saving}
                    onClick={() => void patch({ resetCacheTtl: true })}>
                    {t('cost.cacheTtl.confirmReset')}
                  </button>
                  <button type="button" className={rows.textButton} disabled={saving} onClick={() => setConfirming(null)}>
                    {t('extensions.cancel')}
                  </button>
                </>
              ) : (
                <button type="button" className={rows.textButton} disabled={saving}
                  onClick={() => setConfirming('reset-cache')}>
                  {t('cost.cacheTtl.reset')}
                </button>
              )}
            </div>
          )}
        </div>

        <div className={rows.sectionCard}>
          <div className={rows.row}>
            <div className={rows.rowText}>
              <span className={rows.rowTitle}>{t('cost.cacheReminder.title')}</span>
              <span className={rows.rowDesc}>{t('cost.cacheReminder.detail')}</span>
            </div>
            <div className={rows.rowControl}>
              <Switch
                checked={snapshot.settings.cacheReminderEnabled === true}
                disabled={saving}
                label={t('cost.cacheReminder.title')}
                onChange={cacheReminderEnabled => void patch({ cacheReminderEnabled })}
              />
            </div>
          </div>
        </div>

        {snapshot.cacheTtl.length === 0 ? (
          <div className={rows.empty}>
            <span className={rows.emptyText}>{t('cost.cacheTtl.empty')}</span>
          </div>
        ) : (() => {
          const modelCounts = new Map<string, number>()
          for (const entry of snapshot.cacheTtl) {
            const pairKey = `${entry.harness}::${entry.model}`
            modelCounts.set(pairKey, (modelCounts.get(pairKey) ?? 0) + 1)
          }
          const resolveSourceTag = (entry: TogetherCostControlSnapshot['cacheTtl'][number]): string | null => {
            const pairKey = `${entry.harness}::${entry.model}`
            if ((modelCounts.get(pairKey) ?? 0) <= 1) return null
            const provider = entry.provider?.trim() ?? ''
            const channels = snapshot.harnesses[entry.harness]?.channels ?? []
            const matched = channels.find(c =>
              c.channelId.toLowerCase() === provider.toLowerCase()
              || c.label.toLowerCase() === provider.toLowerCase(),
            )
            if (matched?.label) return matched.label
            if (!provider || provider === 'default' || provider.startsWith('federated/')) {
              return t('cost.cacheTtl.sourceDefault')
            }
            return provider.length > 12 ? `${provider.slice(0, 8)}…` : provider
          }
          return (
            <div className={css.ttlList} role="list" aria-label={t('cost.cacheTtl.title')}>
              {snapshot.cacheTtl.map(entry => {
                const status = entry.status === 'awaiting_next_turn'
                  ? 'awaiting_next_turn'
                  : entry.totalHits + entry.totalMisses > 0
                    ? 'ready'
                    : 'awaiting_next_turn'
                const hasLongBound = status === 'ready'
                  && hasVerifiedLowerBound(entry.estimatedTtlMs, entry.observedMaxHitMs)
                const longDuration = hasLongBound
                  ? formatObservedFloor(entry.observedMaxHitMs!, t)
                  : null
                const estState = status === 'awaiting_next_turn'
                  ? 'awaiting'
                  : hasLongBound
                    ? 'long'
                    : entry.estimatedTtlMs === null
                      ? 'infinite'
                      : entry.estimatedTtlMs <= 0
                        ? 'zero'
                        : 'finite'
                const estLabel = estState === 'awaiting'
                  ? t('cost.cacheTtl.awaiting')
                  : estState === 'long' && longDuration
                    ? t('cost.cacheTtl.greaterThan', { duration: longDuration })
                    : estState === 'infinite'
                      ? t('cost.cacheTtl.infinite')
                      : estState === 'zero'
                        ? t('cost.cacheTtl.zero')
                        : t('cost.cacheTtl.minutes', { min: String(Math.round((entry.estimatedTtlMs ?? 0) / 60_000)) })
                const estTooltip = estState === 'long' && longDuration
                  ? t('cost.cacheTtl.greaterThanTooltip', { duration: longDuration })
                  : undefined
                const hasFiniteTtl = status === 'ready' && entry.estimatedTtlMs !== null
                const predTotal = entry.predictionTotal ?? 0
                const predCorrect = entry.predictionCorrect ?? 0
                const predFalseExpired = entry.falseExpired ?? 0
                const predFalseWarm = entry.falseWarm ?? 0
                const accPercent = predTotal > 0 ? Math.round((predCorrect / predTotal) * 100) : null
                const accTone = accPercent === null
                  ? undefined
                  : accPercent >= 80
                    ? 'high'
                    : accPercent >= 50
                      ? 'medium'
                      : 'low'
                const accTooltip = predTotal > 0
                  ? t('cost.cacheTtl.accuracyTooltip', {
                    total: String(predTotal),
                    correct: String(predCorrect),
                    falseExpired: String(predFalseExpired),
                    falseWarm: String(predFalseWarm),
                  })
                  : undefined
                const hitRateStr = formatCacheHitRate(entry.totalHits, entry.totalMisses)
                const hitTone = cacheHitRateTone(entry.totalHits, entry.totalMisses)
                const hitRateTooltip = t('cost.cacheTtl.hitRateTooltip', {
                  hits: String(entry.totalHits),
                  misses: String(entry.totalMisses),
                })
                const sourceTag = resolveSourceTag(entry)
                const harnessLabel = t(`harness.${entry.harness}`)
                return (
                  <div key={entry.key} className={css.ttlItem} role="listitem">
                    <div className={css.ttlHead}>
                      <div
                        className={css.ttlIdentity}
                        title={`${entry.harness} / ${entry.provider} / ${entry.model}`}
                      >
                        <Mark svg={harnessIcon(entry.harness)} className={`${rows.mark} ${css.ttlMark}`} />
                        <div className={css.ttlModelMeta}>
                          <span className={`${rows.mono} ${css.ttlModelName}`}>{entry.model}</span>
                          <span className={css.ttlModelSub}>
                            <span>{harnessLabel}</span>
                            {sourceTag && (
                              <>
                                <span className={css.ttlSubSep} aria-hidden="true">·</span>
                                <span className={css.ttlSourceTag}>{sourceTag}</span>
                              </>
                            )}
                          </span>
                        </div>
                      </div>

                      <div className={css.ttlStatus}>
                        <span className={css.ttlEst} data-state={estState} title={estTooltip}>
                          {(estState === 'finite' || estState === 'zero' || estState === 'long') && (
                            <span className={css.ttlEstDot} aria-hidden="true" />
                          )}
                          <span>{estLabel}</span>
                        </span>
                        {status === 'awaiting_next_turn' ? (
                          <span className={css.confPill}>
                            {t('cost.cacheTtl.observedTurns', { count: String(Math.max(1, entry.totalObserved ?? 1)) })}
                          </span>
                        ) : (
                          <span className={css.confPill} data-confidence={entry.confidence}>
                            {t(`cost.cacheTtl.conf.${entry.confidence}`)}
                          </span>
                        )}
                      </div>
                    </div>

                    {status === 'ready' && (
                      <div className={css.ttlMetaRow}>
                        <span className={css.ttlMetric} title={hitRateTooltip}>
                          <span className={css.ttlMetricLabel}>{t('cost.cacheTtl.hitRate')}</span>
                          <span className={css.ttlMetricVal} data-tone={hitTone}>
                            {hitRateStr ?? '—'}
                          </span>
                          <span className={css.ttlMetricSub}>
                            ({entry.totalHits}/{entry.totalMisses})
                          </span>
                        </span>
                        {hasFiniteTtl && (
                          <span className={css.ttlMetric} title={accTooltip}>
                            <span className={css.ttlMetricLabel}>{t('cost.cacheTtl.accuracy')}</span>
                            {accPercent === null ? (
                              <span className={css.ttlMetricMuted}>{t('cost.cacheTtl.accuracyPending')}</span>
                            ) : (
                              <>
                                <span className={css.ttlMetricVal} data-tone={accTone}>
                                  {accPercent}%
                                </span>
                                <span className={css.ttlMetricSub}>
                                  ({predCorrect}/{predTotal})
                                </span>
                              </>
                            )}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )
        })()}
      </section>
    </div>
  )
}
