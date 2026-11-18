/** One quiet line for a panel: a write in flight, the moment it lands, or a retry. */
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { GLYPH_CHECK } from './glyphs.ts'
import { Mark } from './Mark.tsx'
import css from './SettingsRows.module.css'

/** What a panel's write queue currently reports. */
export type SaveState = 'idle' | 'saving' | 'saved' | 'failed'

/**
 * @param props Locale, the queue's state, and the retry the failed state offers.
 * @returns The status line, empty while nothing is happening.
 */
export function SaveStatus({ t, state, onRetry }: PropsLocale<'federatedHarness'> & {
  readonly state: SaveState
  readonly onRetry?: (() => void) | undefined
}) {
  if (state === 'failed') {
    return <span className={`${css.status} ${css.statusError}`} role="status">
      {t('settings.unsynced')}
      <button type="button" className={css.textButton} onClick={onRetry}>{t('settings.retry')}</button>
    </span>
  }
  if (state === 'saved') {
    return <span className={css.status} role="status">
      <Mark svg={GLYPH_CHECK} className={css.statusMark} />{t('settings.saved')}
    </span>
  }
  return <span className={css.status} role="status">{state === 'saving' ? t('settings.saving') : ''}</span>
}
