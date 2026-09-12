/**
 * One reviewer verdict, rendered inside the tool card whose call it answers:
 * the state, its risk, the reviewer, and the reason the model was given.
 * @module dsh-federated-harness/client/ReviewStrip
 */

import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { FederatedHarnessKey } from './locales.ts'
import css from './ReviewStrip.module.css'

/** One review record the host control route returns. */
export interface ReviewRecord {
  /** Native call id the review answered, when the ask carried one. */
  readonly callId?: string
  readonly status: 'reviewing' | 'approved' | 'denied' | 'escalated' | 'failed'
  readonly source: 'list' | 'model' | 'human'
  readonly rationale?: string
  readonly risk?: string
  readonly model?: string
}

function statusKey(status: ReviewRecord['status']): FederatedHarnessKey {
  switch (status) {
    case 'reviewing': return 'review.reviewing'
    case 'approved': return 'review.approved'
    case 'denied': return 'review.denied'
    case 'escalated': return 'review.escalated'
    case 'failed': return 'review.failed'
  }
}

/**
 * Render one verdict strip.
 * @param props - the review record and the plugin dictionary.
 * @returns the strip the owning tool card shows above its output.
 */
export function ReviewStrip({ review, t }: {
  readonly review: ReviewRecord
  readonly t: PropsLocale<'federatedHarness'>['t']
}) {
  return (
    <div className={css.strip} data-status={review.status} data-federated-review-inline>
      <div className={css.head}>
        <span className={css.dot} aria-hidden />
        <span className={css.title}>{t('review.title')}</span>
        <span className={css.status}>{t(statusKey(review.status))}</span>
        {review.source === 'list' ? <span className={css.meta}>{t('review.byList')}</span> : null}
        {review.risk === undefined ? null : (
          <span className={css.meta}>{t('review.risk')} {review.risk}</span>
        )}
        {review.status === 'reviewing' && review.model !== undefined
          ? <span className={css.meta}>{review.model}</span>
          : null}
      </div>
      {review.rationale === undefined ? null : (
        <p className={css.reason}>{t('review.reason')}: {review.rationale}</p>
      )}
    </div>
  )
}
