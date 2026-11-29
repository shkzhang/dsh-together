/** Read and render local diagnostics without adding transcript events. */
import { useEffect, useState } from 'react'
import { DisclosureRow, IconContextInjectionOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { InstructionTrace } from '../invocations.ts'
import css from './InstructionTraceRows.module.css'

type Locale = PropsLocale<'federatedHarness'>
const LIVE_REFRESH_MS = 1000

function TraceRow({ trace, t }: Locale & { readonly trace: InstructionTrace }) {
  const [open, setOpen] = useState(false)
  return <DisclosureRow icon={<IconContextInjectionOutlineRegular size={14} />}
    title={t(trace.channel === 'message' ? 'card.instructions.messageTitle' : 'card.instructions.title')} rowClassName={css.row} titleClassName={css.title}
    open={open} expandable expandOnRowClick previewChevron keepContentWhenOpen
    onToggle={() => { setOpen(value => !value) }}
    collapsedContent={<><span className={css.separator} aria-hidden /><span className={css.source}>
      {t(`harness.${trace.harness}`)}{trace.channel === 'message' ? null : ` · ${t(`card.instructions.${trace.channel}`)}`}
    </span></>}>
    {open && (trace.channel === 'message'
      ? <pre className={css.body} aria-label={t('card.instructions.messageTitle')}>
        {trace.textBlocks.join('\n\n')}
        {trace.attachments.length > 0 && <>{'\n\n'}{t('card.instructions.attachments')}{'\n'}
          {trace.attachments.map(({ name, mediaType, sizeBytes }, i) =>
            `${i + 1}. ${name === undefined ? '' : `${name} · `}${mediaType} · ${sizeBytes} B`).join('\n')}
        </>}
      </pre>
      : <pre className={css.body} aria-label={t('card.instructions.body')}>{trace.text}</pre>)}
  </DisclosureRow>
}

/**
 * Show saved deliveries as soon as they are available; closed turns only read once per mount.
 * @param props - Session and turn identity, live status, and the local diagnostics reader.
 * @returns Collapsed context rows or nothing when no diagnostics were recorded.
 */
export function InstructionTraceRows({ sessionId, turn, live, load, t }: Locale & {
  readonly sessionId: string
  readonly turn: number
  readonly live: boolean
  readonly load: (sessionId: string, turn: number) => Promise<readonly InstructionTrace[]>
}) {
  const [saved, setSaved] = useState<{ sessionId: string; turn: number; traces: readonly InstructionTrace[] }>()
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      try {
        const traces = await load(sessionId, turn)
        if (active) setSaved({ sessionId, turn, traces })
      } catch (error) {
        // Keep the last successful read on a temporary connection error.
      } finally {
        if (active && live) timer = setTimeout(() => { void read() }, LIVE_REFRESH_MS)
      }
    }
    void read()
    return () => { active = false; clearTimeout(timer) }
  }, [load, sessionId, turn, live])
  if (saved?.sessionId !== sessionId || saved.turn !== turn || saved.traces.length === 0) return null
  return <>{saved.traces.map((trace, index) => <TraceRow key={index} trace={trace} t={t} />)}</>
}
