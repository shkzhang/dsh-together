/** Compact plan windows and read-only details for the active Harness. */
import { useEffect, useRef, type CSSProperties } from 'react'
import { HoverCard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ExternalHarnessId } from '../contracts.ts'
import type { NativeQuota, NativeQuotaWindow } from '../native-quota.ts'
import type { AppearanceSettings } from '../appearance.ts'
import type { FederatedHarnessKey } from './locales.ts'
import css from './HarnessQuota.module.css'

type Translate = (key: FederatedHarnessKey) => string
/** Read the latest quota from an external adapter. */
export type HarnessQuotaLoader = (harness: ExternalHarnessId, refresh?: 'auto') => Promise<NativeQuota>
export type QuotaStyle = NonNullable<AppearanceSettings['quotaStyle']>

function duration(minutes: number, t: Translate): string {
  const days = minutes % 1440 === 0
  const hours = minutes % 60 === 0
  return t(days ? 'quota.days' : hours ? 'quota.hours' : 'quota.minutes')
    .replace('{count}', String(minutes / (days ? 1440 : hours ? 60 : 1)))
}

function rowTitle(window: NativeQuotaWindow, t: Translate): string {
  const pool = window.label ?? (window.pool === undefined ? undefined : t(`quota.${window.pool}`))
  const period = window.period === 'month' ? t('quota.month') : window.minutes === undefined ? undefined : duration(window.minutes, t)
  return [pool, period].filter(Boolean).join(' · ') || t('quota.pool')
}

function compactPeriod(window: NativeQuotaWindow, t: Translate): string | undefined {
  if (window.period === 'month') return t('quota.shortMonth')
  if (window.minutes === undefined) return undefined
  const minutes = window.minutes
  return minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`
}

function compactPool(window: NativeQuotaWindow, t: Translate): string | undefined {
  if (window.label !== undefined) {
    if (window.label === 'OpenCode Go') return undefined
    if (/^Gemini(?: models?| pool)?$/iu.test(window.label)) return 'Gemini'
    if (claudeGptPool.test(window.label)) return 'Claude'
    if (window.label === 'premium interactions') return t('quota.shortPremium')
    if (window.label === 'completions') return t('quota.shortCompletions')
    if (window.label === 'chat') return t('quota.shortChat')
    return window.label
  }
  if (window.pool === 'cursorIncluded') return t('quota.shortIncluded')
  return window.pool === undefined || window.pool === 'all' ? undefined : t(`quota.${window.pool}`)
}

const claudeGptPool = /^Claude\s+(?:and|&)\s+GPT(?:\s+models?)?$/iu
const resetFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const resetTimeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const localDayFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })
const resetDayFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
const usdFormat = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', currencyDisplay: 'code' })

/** @param props - The percentage remaining and how to draw it. @returns An accessible-by-adjacent-text quota graphic. */
export function QuotaGraphic({ style, percent }: { readonly style: QuotaStyle; readonly percent: number }) {
  const tone = percent <= 0 ? 'empty' : percent <= 20 ? 'critical' : percent <= 50 ? 'low' : 'normal'
  if (style === 'bar') return <span className={css.graphic} data-quota-graphic={style} data-quota-tone={tone} style={{ '--quota-remaining': `${percent}%` } as CSSProperties} aria-hidden="true" />

  const angle = percent * Math.PI / 50
  return <svg className={css.graphic} data-quota-graphic={style} data-quota-tone={tone} viewBox="0 0 20 20" aria-hidden="true">
    <circle className={css.rim} cx="10" cy="10" r="9" />
    <circle className={css.track} cx="10" cy="10" r="7" />
    {percent >= 100 ? <circle className={css.fill} cx="10" cy="10" r="7" />
      : percent > 0 ? <path className={css.fill} d={`M 10 10 V 3 A 7 7 0 ${percent > 50 ? 1 : 0} 1 ${10 + 7 * Math.sin(angle)} ${10 - 7 * Math.cos(angle)} Z`} />
        : null}
  </svg>
}

/** Required continuous hover time inside the quota popover before auto-refresh fires. */
export const QUOTA_HOVER_DWELL_MS = 2_000

function QuotaOpenEffect({ onOpen, dwellMs = QUOTA_HOVER_DWELL_MS }: {
  readonly onOpen?: (() => void) | undefined
  readonly dwellMs?: number | undefined
}) {
  const callbackRef = useRef(onOpen)
  callbackRef.current = onOpen
  useEffect(() => {
    if (callbackRef.current === undefined) return
    if (dwellMs <= 0) {
      callbackRef.current()
      return
    }
    const timer = window.setTimeout(() => {
      callbackRef.current?.()
    }, dwellMs)
    return () => { window.clearTimeout(timer) }
  }, [dwellMs])
  return null
}

function resetsOnTimestamp(resetsOn: { readonly month: number; readonly day: number }, observedAt: number): number {
  const obs = new Date(observedAt)
  const obsUtcDay = Date.UTC(obs.getUTCFullYear(), obs.getUTCMonth(), obs.getUTCDate())
  let target = Date.UTC(obs.getUTCFullYear(), resetsOn.month - 1, resetsOn.day)
  if (target < obsUtcDay) target = Date.UTC(obs.getUTCFullYear() + 1, resetsOn.month - 1, resetsOn.day)
  return target
}

/** @param props - Quota snapshot, appearance, labels, and optional popover-open hook. @returns A quota display with portaled details. */
export function HarnessQuota({ quota, style, t, onOpen, onOpenDwellMs, embedded = false }: {
  readonly quota: NativeQuota
  readonly style: QuotaStyle
  readonly t: Translate
  readonly onOpen?: (() => void) | undefined
  readonly onOpenDwellMs?: number | undefined
  readonly embedded?: boolean
}) {
  const hideTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(hideTimer.current), [])
  const revealScroll = ({ currentTarget }: { currentTarget: HTMLElement }) => {
    currentTarget.dataset.scrolling = ''
    window.clearTimeout(hideTimer.current)
    hideTimer.current = window.setTimeout(() => { delete currentTarget.dataset.scrolling }, 900)
  }
  if (quota.status !== 'ready') return null
  const pools = quota.windows.map(window => compactPool(window, t))
  const hasClaudeGptPool = quota.windows.some(window => window.label !== undefined && claudeGptPool.test(window.label))
  const now = Date.now()
  const today = new Date(now).toDateString()
  const windows = quota.windows.map((window, index) => {
    const title = rowTitle(window, t)
    const percent = window.unlimited || window.usedPercent === undefined ? undefined : Math.min(100, Math.max(0, 100 - window.usedPercent))
    const value = window.unlimited ? t('quota.unlimitedWindow') : percent === undefined ? undefined : `${numberFormat.format(percent)}%`
    const expired = window.resetsAt !== undefined
      ? window.resetsAt <= now
      : window.resetsOn !== undefined && now >= resetsOnTimestamp(window.resetsOn, quota.observedAt)
    const reset = expired
      ? t('quota.resetDone')
      : window.resetsAt !== undefined ? resetFormat.format(window.resetsAt)
      : window.resetsOn === undefined ? undefined : resetDayFormat.format(Date.UTC(2000, window.resetsOn.month - 1, window.resetsOn.day))
    const shortReset = expired
      ? t('quota.resetDone')
      : window.resetsAt === undefined ? reset
      : new Date(window.resetsAt).toDateString() === today ? resetTimeFormat.format(window.resetsAt) : localDayFormat.format(window.resetsAt)
    const remaining = percent === undefined ? value : t('quota.remaining').replace('{percent}', numberFormat.format(percent))
    const resetDetail = reset === undefined ? undefined : expired ? reset : t('quota.resets').replace('{time}', reset)
    const detail = [title, remaining, resetDetail].filter(Boolean).join(' · ')
    const pool = pools[index]
    const period = compactPeriod(window, t)
    const shortTitle = [pool, period].filter(Boolean).join(' ') || title
    const label = pool === undefined || (hasClaudeGptPool && pool === 'Gemini') ? (period ?? shortTitle)
      : period !== undefined && (hasClaudeGptPool || pools.indexOf(pool) !== pools.lastIndexOf(pool)) ? shortTitle : pool
    return { label, shortTitle, percent, value, reset, shortReset, resetDetail, detail, unlimited: window.unlimited }
  })
  const credits = quota.credits?.unlimited ? t('quota.unlimited') : quota.credits?.balance === undefined ? undefined
    : t('quota.credits').replace('{balance}', numberFormat.format(quota.credits.balance))
  const prepaid = quota.prepaidUsd === undefined ? undefined : t('quota.prepaid').replace('{balance}', usdFormat.format(quota.prepaidUsd))
  const details = [t('quota.title'), ...windows.map(window => window.detail), credits, prepaid,
    t('quota.observed').replace('{time}', resetFormat.format(quota.observedAt))].filter(Boolean).join('\n')
  if (embedded) {
    return <div className={css.embedded}>
      <div className={css.embeddedList} data-together-quota-details data-embedded=""
        data-count={windows.length} role="group" aria-label={t('quota.title')}>
        <QuotaOpenEffect onOpen={onOpen} dwellMs={onOpenDwellMs} />
        {windows.map(({ shortTitle, percent, value, shortReset, resetDetail, detail, unlimited }, index) => (
          <div className={css.embeddedItem} key={index} role="group" aria-label={detail} title={detail}>
            {percent !== undefined ? <QuotaGraphic style={style} percent={percent} />
              : unlimited ? <span className={css.embeddedUnlimited} aria-hidden="true">∞</span> : null}
            <span className={css.embeddedTitle}>{shortTitle}</span>
            {value === undefined && shortReset === undefined ? null : <span className={css.embeddedMetrics}>
              {value === undefined ? null : <span className={css.embeddedValue}>{value}</span>}
              {shortReset === undefined ? null : <span className={css.embeddedReset} title={resetDetail ?? shortReset}>
                {shortReset}
              </span>}
            </span>}
          </div>
        ))}
        {credits === undefined ? null : <span className={css.embeddedBalance}>{credits}</span>}
        {prepaid === undefined ? null : <span className={css.embeddedBalance}>{prepaid}</span>}
      </div>
    </div>
  }
  const content = (
      <div className={css.details} data-together-quota-details role="group" aria-label={t('quota.title')}>
        <QuotaOpenEffect onOpen={onOpen} dwellMs={onOpenDwellMs} />
        {windows.map(({ shortTitle, percent, value, shortReset, resetDetail, detail }, index) => (
          <div className={css.detailItem} key={index} role="group" aria-label={detail}>
            <div className={css.detailTitle}>{shortTitle}</div>
            {value === undefined && shortReset === undefined ? null : <div className={css.detailValue}>
              {value}
              {shortReset === undefined ? null : <span className={css.reset}
                title={resetDetail ?? shortReset}>
                {value === undefined ? shortReset : ` · ${shortReset}`}
              </span>}
            </div>}
            {percent === undefined ? null : <QuotaGraphic style="bar" percent={percent} />}
          </div>
        ))}
        {credits === undefined ? null : <span className={css.balance}>{credits}</span>}
        {prepaid === undefined ? null : <span className={css.balance}>{prepaid}</span>}
      </div>
  )
  return <div className={css.host}>
    <HoverCard inline openDelayMs={150} anchor={
      <span className={css.quota} data-quota-style={style} tabIndex={0} role="group" aria-label={details}
        onPointerEnter={revealScroll} onScroll={revealScroll}>
        {windows.map(({ label, percent, unlimited }, index) => <span className={css.window} key={index}>
          <span className={css.title}>{label}</span>
          {percent !== undefined ? <QuotaGraphic style={style} percent={percent} /> : unlimited ? <span aria-hidden="true">∞</span> : null}
        </span>)}
        {windows.length === 0 ? <span>{prepaid ?? credits ?? t('quota.shortBalance')}</span> : null}
      </span>
    } content={content} />
  </div>
}
