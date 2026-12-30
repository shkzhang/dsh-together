/** Model preview card shown beside, or above, the picker while a model row is hovered or focused. */
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { MODEL_INSIGHT_LAYOUTS } from '../appearance.ts'
import type { HarnessId, HarnessModelInfo } from '../contracts.ts'
import { effortLabel } from './effort-label.ts'
import {
  compareModelCosts, indexModelInsights, matchModelInsight, MODEL_INSIGHT_METRICS, modelInsightMetrics,
  MODEL_INSIGHTS_ROUTE, modelInsightsSchema, rankModelScores,
  type ModelInsight, type ModelInsightMetric, type ModelInsightRank, type ModelInsights,
} from '../model-insights.ts'
import type { FederatedHarnessKey } from './locales.ts'
import { Mark } from './Mark.tsx'
import css from './ModelInsightCard.module.css'

type Translate = (key: FederatedHarnessKey) => string
type Layout = typeof MODEL_INSIGHT_LAYOUTS[number]
type Measure = 'score' | 'cost'
type Placement = 'right' | 'left' | 'above'
const GAP = 8
const EDGE = 8
/** Narrowest side placement; below this the card falls back above the picker. */
const SIDE_MIN = 320
const SIDE_MAX = 400
/** Leaving a row keeps the card this long so the pointer can reach it. */
const LEAVE_MS = 200
/** A row entered on the way to the card waits this long before replacing it. */
const AIM_MS = 140
const METRIC_STORAGE = 'dsh-together.model-insight-metric'
let cachedInsightsSnapshot: ModelInsights | undefined

interface ModelIdentity {
  readonly id: string
  readonly resolvedModel?: string | undefined
}

/** Value already resolved by the picker's catalog. */
interface PreviewRow extends ModelIdentity {
  readonly harnessId: HarnessId
  readonly name: string
  readonly icon: string
  readonly kimi?: HarnessModelInfo
}

/**
 * @param menu Picker bounds.
 * @param viewport Window width.
 * @returns Whether the card fits beside the picker; otherwise it is placed above.
 */
export function modelInsightFitsBeside(menu: { readonly left: number; readonly right: number }, viewport: number): boolean {
  return Math.max(viewport - menu.right, menu.left) - GAP - EDGE >= SIDE_MIN
}

function fill(template: string, values: Readonly<Record<string, ReactNode>>): ReactNode[] {
  return template.split(/(\{\w+\})/u).map((part, index) => {
    const name = /^\{(\w+)\}$/u.exec(part)?.[1]
    return name === undefined || !(name in values) ? part : <Fragment key={index}>{values[name]}</Fragment>
  })
}

/** Column labels wrap at spaces only, so "GPT-6.1 Sol" never splits inside "GPT-6.1". */
function unbroken(name: string): string {
  return name.replaceAll('-', '\u2011')
}

function storedMetric(): ModelInsightMetric | undefined {
  try {
    const value = window.localStorage.getItem(METRIC_STORAGE)
    return MODEL_INSIGHT_METRICS.find(metric => metric === value)
  } catch (error) {
    // Storage can be unavailable in hardened renderers; the priority order still applies.
    return undefined
  }
}

function storeMetric(metric: ModelInsightMetric): void {
  try {
    window.localStorage.setItem(METRIC_STORAGE, metric)
  } catch (error) {
    // Storage can be unavailable in hardened renderers; the choice lasts for this picker only.
  }
}

/** Narrowest column that keeps a two-line model name legible. */
const COLUMN_MIN = 54
/** Rows shown by the bars and list layouts. */
const ROW_LIMIT = 6

/** Bar extent in percent: scores share a floor below the lowest value; costs use a log scale. */
function extents(rows: readonly ModelInsightRank[], measure: Measure): number[] {
  const values = rows.map(row => measure === 'cost' ? Math.log(Math.max(row.value, 1e-6)) : row.value)
  const max = Math.max(...values)
  const min = Math.min(...values)
  if (max === min) return values.map(() => 64)
  const floor = measure === 'cost' ? min : min - (max - min) * 0.4
  return values.map(value => 10 + 90 * (value - floor) / (max - floor))
}

function useFormatters(lang: string) {
  return useMemo(() => {
    // Arena ratings are four-digit; one decimal only helps the smaller ECI scale.
    const wide = new Intl.NumberFormat(lang, { maximumFractionDigits: 0 })
    const narrow = new Intl.NumberFormat(lang, { maximumFractionDigits: 1 })
    const integer = new Intl.NumberFormat(lang)
    const cost = (value: number): string => {
      if (value > 0 && value < 0.01) return '<0.01×'
      const digits = value >= 10 ? 0 : value >= 1 ? 1 : 2
      return `${new Intl.NumberFormat(lang, { maximumFractionDigits: digits }).format(value)}×`
    }
    return { value: (value: number, measure: Measure) => measure === 'cost' ? cost(value)
      : (value >= 1000 ? wide : narrow).format(value), integer }
  }, [lang])
}

function Chart({ rows, measure, layout, baseline, format, t }: {
  readonly rows: readonly ModelInsightRank[]; readonly measure: Measure; readonly layout: Layout
  readonly baseline?: string | undefined; readonly format: ReturnType<typeof useFormatters>; readonly t: Translate
}) {
  const sizes = extents(rows, measure)
  const item = (row: ModelInsightRank, index: number, body: ReactNode) => <Fragment key={row.model.id}>
    {row.gapBefore && <span className={css.gap} aria-hidden>⋯</span>}
    <div className={css.item} data-current={row.current} data-baseline={row.model.id === baseline} data-rank={row.rank}
      style={{ '--extent': `${sizes[index]}%` } as CSSProperties}>{body}</div>
  </Fragment>
  const tag = (row: ModelInsightRank) => row.model.id === baseline && <span className={css.badge}>{t('insight.baseline')}</span>
  if (layout === 'columns') return <div className={css.columns}>
    {rows.map((row, index) => item(row, index, <>
      <span className={css.value}>{format.value(row.value, measure)}</span>
      <span className={css.track}><i /></span>
      <span className={css.name} title={row.model.name}>{unbroken(row.model.name)}</span>
      <span className={css.rank}>#{format.integer.format(row.rank)}{tag(row)}</span>
    </>))}
  </div>
  return <div className={css.rows} data-layout={layout}>
    {rows.map((row, index) => item(row, index, <>
      <span className={css.rank}>#{format.integer.format(row.rank)}</span>
      <span className={css.name} title={row.model.name}><span className={css.label}>{row.model.name}</span>{tag(row)}</span>
      {layout === 'scale' && <span className={css.track}><i /></span>}
      <span className={css.value}>{format.value(row.value, measure)}</span>
    </>))}
  </div>
}

function PreviewCard({ row, insight, snapshot, harness, supported, metric, onMetric, layout, t, anchor, id, hold, leave, footer }: {
  readonly footer: ReactNode
  readonly row: PreviewRow; readonly insight: ModelInsight | undefined; readonly snapshot: ModelInsights | undefined
  readonly harness: readonly ModelInsight[]; readonly supported: readonly ModelInsight[]
  readonly metric: ModelInsightMetric | undefined; readonly onMetric: (metric: ModelInsightMetric) => void
  readonly layout: Layout; readonly t: Translate; readonly anchor: RefObject<HTMLDivElement | null>; readonly id: string
  readonly hold: () => void; readonly leave: () => void
}) {
  const [position, setPosition] = useState<{ placement: Placement; left: number; bottom: number; width: number; room: number }>()
  const cardRef = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const menu = anchor.current
    if (menu === null) return
    const reposition = () => {
      const rect = menu.getBoundingClientRect()
      const clearance = window.getComputedStyle(document.documentElement).getPropertyValue('--dsh-frame-top-clearance')
      const safeTop = Math.max(EDGE, Number.parseFloat(clearance) || 0)
      const viewport = window.innerWidth
      if (modelInsightFitsBeside(rect, viewport)) {
        const right = viewport - rect.right - GAP - EDGE
        const placement = right >= SIDE_MIN || right >= rect.left - GAP - EDGE ? 'right' : 'left'
        const width = Math.min(SIDE_MAX, placement === 'right' ? right : rect.left - GAP - EDGE)
        setPosition({
          placement, width, bottom: window.innerHeight - rect.bottom, room: rect.bottom - safeTop,
          left: placement === 'right' ? rect.right + GAP : rect.left - GAP - width,
        })
        return
      }
      const width = Math.min(Math.max(rect.width, 520), viewport - EDGE * 2)
      const left = Math.min(Math.max(rect.left + (rect.width - width) / 2, EDGE), viewport - width - EDGE)
      setPosition({ placement: 'above', left, width, bottom: window.innerHeight - rect.top + GAP, room: rect.top - safeTop - GAP })
    }
    reposition()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(reposition)
    observer?.observe(menu)
    // Picker repositions by inline styles when the size or selection changes.
    const styleObserver = new MutationObserver(reposition)
    styleObserver.observe(menu, { attributes: true, attributeFilter: ['style'] })
    window.addEventListener('resize', reposition)
    return () => {
      styleObserver.disconnect()
      observer?.disconnect()
      window.removeEventListener('resize', reposition)
    }
  }, [anchor])
  const metrics = useMemo(() => insight === undefined ? [] : modelInsightMetrics(insight), [insight])
  const shownMetric = metric !== undefined && metrics.includes(metric) ? metric : metrics[0]
  // Card and section paddings from the stylesheet; above the picker the two sections share a row.
  const chartWidth = position === undefined ? 0
    : position.placement === 'above' ? (position.width - 20 - 16) / 2 : position.width - 20
  const limit = layout === 'columns' ? Math.max(3, Math.floor(chartWidth / COLUMN_MIN)) : ROW_LIMIT
  const scope = useMemo(() => ({ picker: harness, supported, limit }), [harness, supported, limit])
  const score = useMemo(() => insight === undefined || snapshot === undefined || shownMetric === undefined ? undefined
    : rankModelScores(snapshot, insight, scope, shownMetric), [snapshot, insight, scope, shownMetric])
  const cost = useMemo(() => insight === undefined || snapshot === undefined ? undefined
    : compareModelCosts(snapshot, insight, scope), [snapshot, insight, scope])
  const lang = t('insight.language') === 'zh' ? 'zh' : 'en'
  const format = useFormatters(lang)
  useLayoutEffect(() => {
    const card = cardRef.current
    if (card === null) return
    // Translations and chart labels wrap differently at the same height.
    for (const density of ['full', 'small', 'compact', 'identity']) {
      card.dataset.density = density
      if (card.scrollHeight <= card.clientHeight + 1) return
    }
    card.dataset.density = footer ? 'scroll' : 'hidden'
  }, [position, row, insight, score, cost, layout, t, footer])
  if (position === undefined || position.room < 44 || position.width <= 0) return null
  const { room, placement, ...style } = position
  const tokens = new Intl.NumberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 })
  const description = insight?.description?.[lang] ?? insight?.description?.en
  const context = row.kimi?.contextWindow ?? insight?.context
  const facts = [
    insight?.publisher[lang] ?? (row.kimi ? t('harness.kimi') : undefined),
    context === undefined ? undefined : `${t('insight.context')} ${row.kimi ? format.integer.format(context) : tokens.format(context)}`,
    insight?.output === undefined ? undefined : `${t('insight.output')} ${tokens.format(insight.output)}`,
  ].filter(Boolean)
  const levels = row.kimi?.reasoningEfforts?.map(level => effortLabel(level.id, t, level.name)) ?? []
  const features = row.kimi?.nativeFeatures?.map(feature => t(`insight.${feature}`)) ?? []
  const strong = (text: string) => <strong>{text}</strong>
  return createPortal(<aside ref={cardRef} id={id} className={css.card} data-model-insight={row.id} data-placement={placement}
    aria-label={row.name} style={{ ...style, maxHeight: room }} onPointerEnter={hold} onPointerLeave={leave}>
    <header className={css.header}>
      <Mark svg={row.icon} className={css.mark} />
      <div className={css.identity}>
        <strong className={css.title}>{row.name}</strong>
        {facts.length > 0 && <span className={css.facts}>{facts.join(' · ')}</span>}
      </div>
    </header>
    {row.kimi && <div className={css.nativeInfo}>
      {levels.length > 1 && <span>{t('menu.effort')} · {levels.join(' / ')}</span>}
      {features.length > 0 && <span>{features.join(' · ')}</span>}
      <span>{t('insight.modelId')} · {row.id}</span>
    </div>}
    {insight === undefined
      ? !row.kimi && <p className={css.summary}>{t('insight.unlisted')}</p>
      : <>
        {description !== undefined && <p className={css.summary}>{description}</p>}
        <div className={css.sections}>
          <section className={css.section} data-measure="score">
            <div className={css.sectionHead}>
              <div className={css.heading}>
                <h4>{t('insight.score')}</h4>
                <p>{score === undefined ? t('insight.noScore')
                  : fill(t('insight.scoreRank'), { rank: strong(format.integer.format(score.current.rank)), total: format.integer.format(score.total) })}</p>
              </div>
              {metrics.length > 0 && <div className={css.segmented} role="tablist" aria-label={t('insight.metrics')}>
                {MODEL_INSIGHT_METRICS.map(candidate => <button key={candidate} type="button" role="tab"
                  aria-selected={candidate === shownMetric} disabled={!metrics.includes(candidate)} data-metric={candidate}
                  onClick={() => onMetric(candidate)}>{t(`insight.${candidate}`)}</button>)}
              </div>}
            </div>
            {score !== undefined && <Chart rows={score.rows} measure="score" layout={layout} format={format} t={t} />}
          </section>
          <section className={css.section} data-measure="cost">
            <div className={css.sectionHead}>
              <div className={css.heading}>
                <h4>{t('insight.cost')}</h4>
                <p>{cost === undefined ? t('insight.noPrice') : <>
                  {strong(format.value(cost.current.value, 'cost'))}
                  <span className={css.dot}>·</span>
                  {fill(t('insight.costRank'), { rank: format.integer.format(cost.current.rank), total: format.integer.format(cost.total) })}
                </>}</p>
              </div>
              {cost !== undefined && <span className={css.basis}>{fill(t('insight.costBasis'), { name: cost.baseline.name })}</span>}
            </div>
            {cost !== undefined && <Chart rows={cost.rows} measure="cost" layout={layout} baseline={cost.baseline.id}
              format={format} t={t} />}
          </section>
        </div>
      </>}
    {footer}
  </aside>, document.body)
}

function insideTriangle(p: readonly [number, number], a: readonly [number, number], b: readonly [number, number],
  c: readonly [number, number]): boolean {
  const side = (u: readonly [number, number], v: readonly [number, number], w: readonly [number, number]) =>
    (v[0] - u[0]) * (w[1] - u[1]) - (v[1] - u[1]) * (w[0] - u[0])
  const d1 = side(a, b, p)
  const d2 = side(b, c, p)
  const d3 = side(c, a, p)
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0))
}

/**
 * @param props Current picker identity, layout and locale; `models` lists the active Harness and
 * `supported` every Harness the picker offers.
 * @returns Row hover controls, the described row key, metric cycling, and the preview card.
 */
export function useModelInsightPreview({ scope, enabled, loadCatalog, layout, anchor, t, models, supported }: {
  readonly scope: string; readonly enabled: boolean; readonly loadCatalog?: boolean | undefined; readonly layout: Layout
  readonly anchor: RefObject<HTMLDivElement | null>; readonly t: Translate
  readonly models: readonly ModelIdentity[]; readonly supported: readonly ModelIdentity[]
}) {
  const id = useId()
  const leaveTimer = useRef<number>()
  const aimTimer = useRef<number>()
  const trail = useRef<[number, number][]>([])
  const [candidate, setCandidate] = useState<{ scope: string; row: PreviewRow; key: string }>()
  const [snapshot, setSnapshot] = useState<ModelInsights | undefined>(() => cachedInsightsSnapshot)
  const [metric, setMetric] = useState<ModelInsightMetric | undefined>(storedMetric)
  const index = useMemo(() => snapshot === undefined ? undefined : indexModelInsights(snapshot), [snapshot])
  const shouldLoad = loadCatalog ?? enabled
  useEffect(() => {
    if (!shouldLoad) return
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch(MODEL_INSIGHTS_ROUTE, { signal: controller.signal })
        if (!response.ok) return
        const result = modelInsightsSchema.safeParse(await response.json())
        if (result.success && !controller.signal.aborted) {
          cachedInsightsSnapshot = result.data
          setSnapshot(result.data)
        }
      } catch (error) {
        // Keep the last valid snapshot when the Host connection is unavailable.
      }
    })()
    return () => { controller.abort() }
    // Refresh the local snapshot each time the picker is shown, never per row.
  }, [shouldLoad])
  const stop = () => {
    window.clearTimeout(leaveTimer.current)
    window.clearTimeout(aimTimer.current)
  }
  useEffect(() => {
    setCandidate(undefined)
    return stop
  }, [enabled, scope])
  const shown = enabled && candidate?.scope === scope ? candidate : undefined
  useEffect(() => {
    if (shown === undefined) return
    const track = (event: PointerEvent) => {
      trail.current = [...trail.current.slice(-3), [event.clientX, event.clientY]]
    }
    document.addEventListener('pointermove', track, { passive: true })
    return () => { document.removeEventListener('pointermove', track) }
  }, [shown !== undefined])
  const clear = () => {
    stop()
    setCandidate(undefined)
  }
  /** True when the latest pointer movement points into the card's near edge. */
  const aiming = (): boolean => {
    const card = document.getElementById(id)
    const from = trail.current[0]
    const to = trail.current.at(-1)
    if (card === null || from === undefined || to === undefined || from === to) return false
    const box = card.getBoundingClientRect()
    const placement = card.dataset.placement
    const edge: [[number, number], [number, number]] = placement === 'right' ? [[box.left, box.top], [box.left, box.bottom]]
      : placement === 'left' ? [[box.right, box.top], [box.right, box.bottom]]
      : [[box.left, box.bottom], [box.right, box.bottom]]
    return insideTriangle(to, from, ...edge)
  }
  const preview = (key: string, row: PreviewRow) => {
    if (!enabled) return
    stop()
    const next = () => { setCandidate({ scope, row, key }) }
    if (shown !== undefined && shown.key !== key && aiming()) aimTimer.current = window.setTimeout(next, AIM_MS)
    else next()
  }
  const leave = () => {
    window.clearTimeout(leaveTimer.current)
    leaveTimer.current = window.setTimeout(clear, LEAVE_MS)
  }
  const info = shown === undefined || index === undefined ? undefined : matchModelInsight(index, shown.row)
  const resolve = (rows: readonly ModelIdentity[]) => index === undefined ? []
    : [...new Map(rows.flatMap(model => {
      const match = matchModelInsight(index, model)
      return match === undefined ? [] : [[match.id, match] as const]
    })).values()]
  const harness = useMemo(() => resolve(models), [index, models])
  const everywhere = useMemo(() => resolve(supported), [index, supported])
  const metrics = info === undefined ? [] : modelInsightMetrics(info)
  const lang = t('insight.language') === 'zh' ? 'zh' : 'en'
  const describeModel = useCallback((identity: ModelIdentity): string | undefined => {
    if (index === undefined) return undefined
    const match = matchModelInsight(index, identity)
    if (match === undefined) return undefined
    const desc = match.description
    return desc?.[lang] ?? desc?.en ?? desc?.zh ?? match.summary[lang] ?? match.summary.en
  }, [index, lang])
  const chooseMetric = (next: ModelInsightMetric) => {
    setMetric(next)
    storeMetric(next)
  }
  return {
    preview, leave, clear, describeModel,
    describedKey: shown?.key, id,
    /** @param step +1 or -1 through the hovered model's available leaderboards. */
    cycleMetric: (step: 1 | -1) => {
      if (metrics.length < 2) return
      const at = Math.max(0, metrics.indexOf(metric !== undefined && metrics.includes(metric) ? metric : metrics[0]!))
      chooseMetric(metrics[(at + step + metrics.length) % metrics.length]!)
    },
    shownHarness: shown?.row.harnessId,
    renderCard: (footer: ReactNode) => shown === undefined ? null : <PreviewCard row={shown.row} footer={footer} insight={info} snapshot={snapshot}
      harness={harness} supported={everywhere} metric={metric} onMetric={chooseMetric}
      layout={layout} t={t} anchor={anchor} id={id} hold={stop} leave={leave} />,
  }
}
