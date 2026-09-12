/**
 * One reviewed tool call, drawn above the tool card it belongs to. The row is
 * owned by this plugin: it matches the same `tool/call` event the shipped tool
 * card renders, reads the reviewer's record for that call from the host
 * control route, and renders nothing when the call was never reviewed.
 * @module dsh-federated-harness/client/ReviewRow
 */

import { useEffect, useState } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import { AUTO_APPROVE_REVIEWS_ROUTE } from '../invocations.ts'
import type { FederatedHarnessKey } from './locales.ts'
import css from './ReviewRow.module.css'

/** Payload this plugin's Chat Definition publishes for one reviewed call. */
export interface ReviewRowData {
  /** Native tool call id the reviewer recorded. */
  readonly callId: string
  /** Tool the call invoked. */
  readonly toolName: string
  /** Attempted action text, so the row renders before any fetch lands. */
  readonly action: string
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    /** Harness review state attached to one native tool call. */
    'federated-review': ReviewRowData
  }
}

/** One review record the host control route returns. */
interface ReviewRecord {
  readonly status: 'reviewing' | 'approved' | 'denied' | 'escalated' | 'failed'
  readonly source: 'list' | 'model' | 'human'
  readonly rationale?: string
  readonly risk?: string
  readonly model?: string
}

/** Props delivered to this row: the node share and the plugin dictionary. */
export type ReviewRowProps =
  PropsRuntime<'conversation.chat.node', 'federated-review'>
  & PropsLocale<'federatedHarness'>

/** How long the row keeps asking for a verdict that has not settled. */
const POLL_ATTEMPTS = 30

/** Delay between review polls, in milliseconds. */
const POLL_INTERVAL_MS = 1_000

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
 * Render one review row.
 * @param props - node share and the plugin dictionary.
 * @returns the review block, or nothing for an unreviewed tool call.
 */
export function ReviewRow({ node, t }: ReviewRowProps) {
  const [review, setReview] = useState<ReviewRecord | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    const poll = async (): Promise<void> => {
      attempts += 1
      let next: ReviewRecord | undefined
      try {
        const url = `${AUTO_APPROVE_REVIEWS_ROUTE}?callId=${encodeURIComponent(node.data.callId)}`
          + `&action=${encodeURIComponent(node.data.action)}`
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
        // A settled verdict is final for this call; a pending one keeps asking.
        if (next.status !== 'reviewing') return
      }
      if (attempts < POLL_ATTEMPTS) timer = setTimeout(() => { void poll() }, POLL_INTERVAL_MS)
    }
    void poll()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [node.data.callId])

  if (review === undefined) return null
  return (
    <div className={css.row} data-status={review.status}>
      <div className={css.head}>
        <span className={css.title}>{t('review.title')}</span>
        <span className={css.status}>{t(statusKey(review.status))}</span>
        {review.risk === undefined ? null : (
          <span className={css.meta}>{t('review.risk')}: {review.risk}</span>
        )}
        {review.source === 'list' ? <span className={css.meta}>{t('review.byList')}</span> : null}
      </div>
      <div className={css.action}>
        <span className={css.tool}>{node.data.toolName}</span>
        <pre className={css.command}>{node.data.action}</pre>
      </div>
      {review.rationale === undefined ? null : (
        <p className={css.reason}>{t('review.reason')}: {review.rationale}</p>
      )}
    </div>
  )
}
