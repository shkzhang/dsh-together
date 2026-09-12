/**
 * The reviewer's verdict for one Tool call, drawn inside that call's own card.
 * This plugin owns the shipped Tool row's `tool.call.detail` entry: it reads
 * the verdict for the call's id from the host control route and renders the
 * decision where the call is, so a call that was never reviewed adds nothing
 * to the transcript.
 * @module dsh-federated-harness/client/ToolReviewDetail
 */

import { useEffect, useState } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import { AUTO_APPROVE_REVIEWS_ROUTE } from '../invocations.ts'
import type { FederatedHarnessKey } from './locales.ts'
import css from './ToolReviewDetail.module.css'

/** One review record the host control route returns. */
interface ReviewRecord {
  readonly status: 'reviewing' | 'approved' | 'denied' | 'escalated' | 'failed'
  readonly source: 'list' | 'model' | 'human'
  readonly rationale?: string
  readonly risk?: string
  readonly model?: string
}

/** Props delivered to the Tool row detail: the call's owner share and the dictionary. */
export type ToolReviewDetailProps =
  PropsRuntime<'tool.call.detail'>
  & PropsLocale<'federatedHarness'>

/** Delay between review polls, in milliseconds. */
const POLL_INTERVAL_MS = 1_000

/** How long a running call keeps asking for its verdict. */
const RUNNING_POLL_ATTEMPTS = 40

/** Longest argument text the fallback lookup sends, matching the host's own bound. */
const MAX_ACTION_TEXT = 400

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
 * @param block - running or settled call the detail belongs to.
 * @returns the call's argument text, truncated to the host's recorded bound.
 */
function actionText(block: PropsRuntime<'tool.call.detail'>['block']): string {
  const raw = 'kind' in block ? block.call?.argsRaw : block.argsRaw
  if (typeof raw !== 'string' || raw === '') return ''
  return raw.length > MAX_ACTION_TEXT ? `${raw.slice(0, MAX_ACTION_TEXT)}\u2026` : raw
}

/**
 * Render one call's review line.
 * @param props - the call's owner share and the plugin dictionary.
 * @returns the verdict strip, or nothing for a call the reviewer never saw.
 */
export function ToolReviewDetail({ callId, block, t }: ToolReviewDetailProps) {
  const [review, setReview] = useState<ReviewRecord | undefined>(undefined)
  const running = !('kind' in block)
  const action = actionText(block)

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    // A settled call has its verdict on record, so one answer is final; a
    // running one keeps asking until the reviewer settles it.
    const budget = running ? RUNNING_POLL_ATTEMPTS : 1
    const poll = async (): Promise<void> => {
      attempts += 1
      let next: ReviewRecord | undefined
      try {
        const url = `${AUTO_APPROVE_REVIEWS_ROUTE}?callId=${encodeURIComponent(callId)}`
          + `&action=${encodeURIComponent(action)}`
        const response = await fetch(url, { headers: { accept: 'application/json' } })
        if (response.ok) {
          const body = await response.json() as { reviews: readonly ReviewRecord[] }
          next = body.reviews[0]
        }
      } catch {
        // A failed poll is not a verdict: keep asking until the attempts run out.
      }
      if (cancelled) return
      if (next !== undefined) {
        setReview(next)
        if (next.status !== 'reviewing') return
      }
      if (attempts < budget) timer = setTimeout(() => { void poll() }, POLL_INTERVAL_MS)
    }
    void poll()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [callId, action, running])

  if (review === undefined) return null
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
