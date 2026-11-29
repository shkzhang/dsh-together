/** Compact, read-only model preview anchored above the picker. */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { MODEL_INSIGHT_LAYOUTS } from '../appearance.ts'
import {
  compareModelInsights, indexModelInsights, matchModelInsight, MODEL_INSIGHTS_ROUTE, modelInsightsSchema,
  type ModelInsight, type ModelInsightComparison, type ModelInsights,
} from '../model-insights.ts'
import type { FederatedHarnessKey } from './locales.ts'
import { Mark } from './Mark.tsx'
import css from './ModelInsightCard.module.css'

type Translate = (key: FederatedHarnessKey) => string
type Layout = typeof MODEL_INSIGHT_LAYOUTS[number]
type Measure = 'score' | 'cost'
const HOVER_MS = 550
const GAP = 6
const EDGE = 8

/** Value already resolved by the picker's catalog, before starting the dwell timer. */
interface PreviewRow {
  readonly id: string
  readonly name: string
  readonly resolvedModel?: string | undefined
  readonly effort?: string | undefined
  readonly icon: string
}

function labelFor(model: ModelInsight): string {
  return model.name.replace(/^(Claude|DeepSeek|Gemini)\s+(?=\S)/u, (prefix) => prefix.startsWith('Gemini') ? prefix : '')
}

function number(row: ModelInsightComparison, measure: Measure): number | undefined {
  return measure === 'score' ? row.score?.value : row.cost
}

function valueLabel(value: number | undefined, measure: Measure): string {
  if (value === undefined) return '—'
  if (measure === 'score') return String(Number(value.toFixed(1)))
  if (value > 0 && value < 0.01) return '<0.01×'
  return `${value.toFixed(2)}×`
}

function maxFor(rows: readonly ModelInsightComparison[], measure: Measure): number {
  return Math.max(measure === 'cost' ? 1 : 0, ...rows.map(row => number(row, measure) ?? 0))
}

function Columns({ rows, measure }: { readonly rows: readonly ModelInsightComparison[]; readonly measure: Measure }) {
  const max = maxFor(rows, measure)
  return <div className={css.columns}>
    {rows.map((row, index) => {
      const value = number(row, measure)
      return <div key={row.model.id} className={css.column} data-current={index === 0}>
        <span>{valueLabel(value, measure)}</span>
        <span className={css.columnSlot} aria-hidden>
          {value !== undefined && <i style={{ height: `${max === 0 ? 0 : value / max * 100}%` }} />}
        </span>
        <span className={css.ordinal}>{index + 1}</span>
      </div>
    })}
  </div>
}

function Scale({ rows }: { readonly rows: readonly ModelInsightComparison[] }) {
  const ranked = rows.map((row, index) => ({ row, index })).filter(({ row }) => row.score !== undefined)
  const min = Math.min(...ranked.map(({ row }) => row.score?.value ?? 0))
  const max = maxFor(rows, 'score')
  return <>
    <div className={css.axis} aria-hidden>
      {ranked.map(({ row, index }) => <i key={row.model.id} data-current={index === 0}
        style={{ left: `${max === min ? 50 : 4 + 92 * ((row.score?.value ?? min) - min) / (max - min)}%` }} />)}
    </div>
    <div className={css.axisLegend}>
      {ranked.map(({ row, index }) => <span key={row.model.id} data-current={index === 0}>
        <span className={css.label}>{labelFor(row.model)}</span> <span>{valueLabel(row.score?.value, 'score')}</span>
      </span>)}
    </div>
  </>
}

function Meter({ value, max, measure }: { readonly value: number | undefined; readonly max: number; readonly measure: Measure }) {
  return <span className={css.meter}>
    <span className={css.track} aria-hidden><i style={{ width: `${value === undefined || max === 0 ? 0 : value / max * 100}%` }} /></span>
    <span>{valueLabel(value, measure)}</span>
  </span>
}

function Comparison({ rows, layout, t }: {
  readonly rows: readonly ModelInsightComparison[]; readonly layout: Layout; readonly t: Translate
}) {
  const score = rows[0]?.score
  const cost = rows[0]?.cost
  const scoreTitle = score === undefined ? t('insight.score') : t(`insight.${score.metric}`)
  const noScore = score === undefined ? <span className={css.missing}>{t('insight.noScore')}</span> : null
  const noPrice = cost === undefined ? <span className={css.missing}>{t('insight.noPrice')}</span> : null
  const scoreMax = maxFor(rows, 'score')
  const costMax = maxFor(rows, 'cost')
  if (layout === 'table') return <table className={css.comparisonTable}>
    <thead><tr><th scope="col">{t('insight.model')}</th><th scope="col">{scoreTitle}</th><th scope="col">{t('insight.cost')}</th></tr></thead>
    <tbody>{rows.map((row, index) => <tr key={row.model.id} data-current={index === 0}>
      <th scope="row"><span className={css.label}>{labelFor(row.model)}</span></th>
      <td>{index === 0 && noScore !== null ? noScore : <Meter value={row.score?.value} max={scoreMax} measure="score" />}</td>
      <td>{index === 0 && noPrice !== null ? noPrice : <Meter value={row.cost} max={costMax} measure="cost" />}</td>
    </tr>)}</tbody>
  </table>
  return <div className={css.comparison} data-layout={layout}>
    <section><h4>{scoreTitle}</h4>{noScore ?? (layout === 'columns'
      ? <Columns rows={rows} measure="score" /> : <Scale rows={rows} />)}</section>
    <section><h4>{t('insight.cost')}</h4>{noPrice ?? (layout === 'columns'
      ? <Columns rows={rows} measure="cost" /> : <div className={css.costRows}>{rows.map((row, index) =>
        <div key={row.model.id} data-current={index === 0}>
          <span className={css.label}>{labelFor(row.model)}</span>
          <Meter value={row.cost} max={costMax} measure="cost" />
        </div>)}</div>)}</section>
    {layout === 'columns' && (noScore === null || noPrice === null) && <ol className={css.columnLegend}>
      {rows.map((row, index) => <li key={row.model.id} data-current={index === 0}>
        <span className={css.ordinal} aria-hidden>{index + 1}</span>
        <span>{labelFor(row.model)}</span>
      </li>)}
    </ol>}
  </div>
}

function PreviewCard({ row, insight, snapshot, layout, t, anchor, id }: {
  readonly row: PreviewRow; readonly insight: ModelInsight | undefined; readonly snapshot: ModelInsights | undefined
  readonly layout: Layout; readonly t: Translate; readonly anchor: RefObject<HTMLDivElement | null>; readonly id: string
}) {
  const [position, setPosition] = useState<{ left: number; bottom: number; width: number; room: number }>()
  const cardRef = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const menu = anchor.current
    if (menu === null) return
    const reposition = () => {
      const { top, left, width } = menu.getBoundingClientRect()
      const clearance = window.getComputedStyle(document.documentElement).getPropertyValue('--dsh-frame-top-clearance')
      const safeTop = Math.max(EDGE, Number.parseFloat(clearance) || 0)
      setPosition({ left, width, bottom: window.innerHeight - top + GAP, room: top - safeTop - GAP })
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
  const comparison = useMemo(() => insight !== undefined && snapshot !== undefined
    ? compareModelInsights(snapshot, insight, row.effort) : [], [insight, snapshot, row.effort])
  useLayoutEffect(() => {
    const card = cardRef.current
    if (card === null) return
    // Translations and chart labels wrap differently at the same height.
    for (const density of ['full', 'medium', 'small', 'identity']) {
      card.dataset.density = density
      if (card.scrollHeight <= card.clientHeight + 1) return
    }
    card.dataset.density = 'hidden'
  }, [position, row, insight, layout, t])
  if (position === undefined || position.room < 44 || position.width <= 0) return null
  const { room, ...style } = position
  const lang = t('insight.language') === 'zh' ? 'zh' : 'en'
  const formatTokens = new Intl.NumberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 })
  const target = comparison[0]
  const benchmark = target?.score
  return createPortal(<aside ref={cardRef} id={id} role="tooltip" className={css.card} data-model-insight={row.id}
    style={{ ...style, maxHeight: room }}>
    <header className={css.header}>
      <Mark svg={row.icon} className={css.mark} />
      <div className={css.identity}>
        <strong className={css.label}>{row.name}</strong>
        {insight !== undefined && <span className={css.label}>{insight.publisher[lang]}</span>}
      </div>
      {insight?.context !== undefined && <span className={css.context}>
        {t('insight.context')} {formatTokens.format(insight.context)}
      </span>}
    </header>
    {insight === undefined ? <p className={css.summary}>{t('insight.unlisted')}</p> : <>
      <p className={css.summary}>{insight.summary[lang]}</p>
      {insight.tags.length > 0 && <div className={css.tags}>{insight.tags.map(tag => <span key={tag}>{t(`insight.${tag}`)}</span>)}</div>}
      <div className={css.compact}>
        <span>{benchmark === undefined ? t('insight.noScore')
          : `${t(`insight.${benchmark.metric}`)} · ${valueLabel(benchmark.value, 'score')}`}</span>
        <span>{target?.cost === undefined ? t('insight.noPrice') : `Sonnet 4.6 · ${valueLabel(target.cost, 'cost')}`}</span>
      </div>
      <div className={css.chart}><Comparison rows={comparison} layout={layout} t={t} /></div>
      <footer className={css.footer}>
        <span className={css.label}>
          Models.dev{benchmark === undefined ? '' : benchmark.metric === 'epoch-eci' ? ' · Epoch AI' : ' · Arena'}
          {benchmark?.effort === undefined ? '' : ` · ${benchmark.effort}`}
        </span>
        <span className={css.costNote}>{t('insight.costBasis')}</span>
      </footer>
    </>}
  </aside>, document.body)
}

/**
 * @param props Current picker identity and position, layout, and locale.
 * @returns Dwell controls, described model row, and a click-through preview.
 */
export function useModelInsightPreview({ scope, enabled, layout, anchor, t }: {
  readonly scope: string; readonly enabled: boolean; readonly layout: Layout
  readonly anchor: RefObject<HTMLDivElement | null>; readonly t: Translate
}) {
  const id = useId()
  const timer = useRef<number>()
  const [candidate, setCandidate] = useState<{ scope: string; row: PreviewRow; key: string }>()
  const [snapshot, setSnapshot] = useState<ModelInsights>()
  const index = useMemo(() => snapshot === undefined ? undefined : indexModelInsights(snapshot), [snapshot])
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch(MODEL_INSIGHTS_ROUTE, { signal: controller.signal })
        if (!response.ok) return
        const result = modelInsightsSchema.safeParse(await response.json())
        if (result.success && !controller.signal.aborted) setSnapshot(result.data)
      } catch (error) {
        // Keep the last valid snapshot when the Host connection is unavailable.
      }
    })()
    return () => { controller.abort() }
    // Refresh the local snapshot each time the picker is shown, never per row.
  }, [enabled])
  useEffect(() => {
    setCandidate(undefined)
    return () => window.clearTimeout(timer.current)
  }, [enabled, scope])
  const clear = () => {
    window.clearTimeout(timer.current)
    setCandidate(undefined)
  }
  const preview = (key: string, row: PreviewRow) => {
    if (!enabled) return
    clear()
    timer.current = window.setTimeout(() => { setCandidate({ scope, row, key }) }, HOVER_MS)
  }
  const shown = enabled && candidate?.scope === scope ? candidate : undefined
  const info = shown === undefined || index === undefined ? undefined : matchModelInsight(index, shown.row)
  return {
    preview, clear,
    describedKey: shown?.key, id,
    card: shown === undefined ? null : <PreviewCard row={shown.row} insight={info}
      snapshot={snapshot} layout={layout} t={t} anchor={anchor} id={id} />,
  }
}
