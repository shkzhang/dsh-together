/** Read-only progress and tool results from the configured member's own Harness. */
import { useEffect, useState } from 'react'
import { DisclosureRow, IconContextInjectionOutlineRegular, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { memberToolCallId, type MemberActivityRow, type MemberActivitySnapshot } from '../team-activity.ts'
import css from './MemberActivityRows.module.css'
import { OfficialToolCard, type OfficialToolCards, type ToolCardChatProps } from './OfficialToolCard.tsx'
import { ReviewStrip } from './ReviewStrip.tsx'
import { useSessionReviews } from './use-session-reviews.ts'

type Locale = PropsLocale<'federatedHarness'>
const REFRESH_MS = 500

function ActivityRow({ row, live, t }: Locale & { readonly row: MemberActivityRow; readonly live: boolean }) {
  const [open, setOpen] = useState(false)
  if (row.kind === 'text') return <div className={css.narration}>{row.text}</div>
  if (row.kind === 'reasoning') return <DisclosureRow title={t('card.member.reasoning')} open={open} icon={<IconContextInjectionOutlineRegular size={14} />}
    expandable expandOnRowClick previewChevron onToggle={() => setOpen(value => !value)}>
    {open && <div className={css.details}><pre>{row.text}</pre></div>}
  </DisclosureRow>
  if (row.kind !== 'tool') return null
  const state = row.output === undefined ? live ? 'running' : 'missing' : row.isError ? 'error' : 'done'
  const status = t(`card.member.${state}`)
  return <DisclosureRow title={row.name || t('card.member.tool')} open={open}
    icon={<StateDot state={state === 'running' ? 'ongoing' : state === 'error' ? 'error' : state === 'missing' ? 'warning' : 'done'} />}
    expandable={row.args !== '' || row.output !== undefined} expandOnRowClick previewChevron
    onToggle={() => setOpen(value => !value)}
    collapsedContent={<span className={css.status}>{status}</span>}>
    {open && <div className={css.details}>
      {row.args !== '' && <><div>{t('card.generic.args')}</div><pre>{row.args}</pre></>}
      {row.output !== undefined && <div>{t('card.handoff.result')}<pre>{row.output}</pre></div>}
    </div>}
  </DisclosureRow>
}

/** @param props - Member step coordinates and live or saved read-only rows. @returns Ordered progress rows. */
export function MemberActivityRows({ sessionId, turn, step, live, rows, load, t, cards, chat = {} }: Locale & {
  readonly sessionId?: string
  readonly turn: number
  readonly step: number
  readonly live: boolean
  readonly rows: readonly MemberActivityRow[] | null
  readonly load: (turn: number, step: number, after: number) => Promise<MemberActivitySnapshot | null>
  /** The Desktop's registered Tool cards; absent keeps the plain rows. */
  readonly cards?: OfficialToolCards | undefined
  /** Chat-node owner props the cards share with the official Tool tree. */
  readonly chat?: ToolCardChatProps
}) {
  const [current, setCurrent] = useState<{ turn: number; step: number; snapshot: MemberActivitySnapshot }>()
  useEffect(() => {
    if (rows !== null) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let revision = 0
    const refresh = async () => {
      try {
        const result = await load(turn, step, revision)
        if (result !== null && active) {
          revision = result.revision
          setCurrent({ turn, step, snapshot: result })
        }
      } catch (error) {
        // Keep the last read if the connection is temporarily unavailable.
      } finally {
        if (active && live) timer = setTimeout(() => { void refresh() }, REFRESH_MS)
      }
    }
    void refresh()
    return () => { active = false; clearTimeout(timer) }
  }, [load, live, rows, turn, step])
  const shown = rows ?? (current?.turn === turn && current.step === step ? current.snapshot.rows : [])
  const reviews = useSessionReviews(shown.some(row => row.kind === 'tool' && row.id !== undefined) ? sessionId : undefined, () => live)
  if (shown.length === 0) return null
  return <section className={css.timeline} aria-label={t('card.member.activity')}>
    {shown.map((row, index) => {
      const plain = <ActivityRow key={index} row={row} live={live} t={t} />
      if (row.kind !== 'tool') return plain
      const callId = memberToolCallId(turn, step, row.id ?? String(index))
      const review = row.id === undefined ? undefined : reviews.findLast(record => record.callId === callId)
      return <div key={index} className={css.tool}>
        {row.output === undefined && !live ? plain : <OfficialToolCard cards={cards} chat={chat} fallback={plain} call={{
          callId, name: row.name, args: row.args, output: row.output, isError: row.isError, meta: row.meta, ...(row.content === undefined ? {} : { content: row.content }), turn, step,
        }} />}
        {review === undefined ? null : <ReviewStrip review={review} t={t} />}
      </div>
    })}
  </section>
}
