import { useMemo } from 'react'
import { MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { CodexProgress } from '../codex-progress.ts'

/** The surrounding Chat seat handles running, expanded, interrupted and folded turns. */
export function CodexProgressRows({ rows, t }: PropsLocale<'federatedHarness'> & { rows: readonly CodexProgress[] }) {
  const labels = useMemo(() => ({
    code: { copyLabel: t('card.codex.copy'), copiedLabel: t('card.codex.copied') },
    footnotes: t('card.codex.footnotes'),
  }), [t])
  return <section aria-label={t('card.codex.progress')}>
    {rows.map(row => <MarkdownText key={row.index} text={row.text} streaming={false} variant="compact" labels={labels} />)}
  </section>
}
