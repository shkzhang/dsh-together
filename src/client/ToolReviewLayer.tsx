/**
 * The reviewer's verdict for a Tool call, drawn inside that call's own card.
 *
 * Official DSH publishes no slot inside a tool row's expanded body, so this
 * layer reaches the card through the anchors the shipped renderer already
 * emits: `data-chat-call-id` on the call row, `data-state` on the card, and the
 * `bodyWrap` element the row's disclosure opens. It reads every reviewed call
 * of the Session in one request per tick, matches records by call id, and
 * portals each verdict into the matching card body — the call stays the
 * transcript's only row, and an unreviewed call gains nothing.
 * @module dsh-federated-harness/client/ToolReviewLayer
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ReviewStrip, type ReviewRecord } from './ReviewStrip.tsx'
import { useSessionReviews } from './use-session-reviews.ts'

/** Props of the transcript layer: the composer seat's Session share and the dictionary. */
export type ToolReviewLayerProps =
  PropsRuntime<'conversation.input.left'>
  & PropsLocale<'federatedHarness'>

/** Attribute the shipped call row carries for every Tool call. */
const CALL_ROW_ATTRIBUTE = 'data-chat-call-id'

/** Selector for the conversation container hosting call rows. */
const CONVERSATION_ROOT_SELECTOR = '[data-conversation-content]'

/** Selector for the body a tool row's disclosure opens, keyed by its class name. */
const BODY_SELECTOR = '[class*="bodyWrap"]'

/** Running call selector scoped inside a call row. */
const RUNNING_CALL_SELECTOR = `[${CALL_ROW_ATTRIBUTE}] [data-state="running"]`

/** One open card body and the call it belongs to. */
interface CardBody {
  readonly callId: string
  readonly element: HTMLElement
}

function conversationRoot(anchor: HTMLElement | null): HTMLElement {
  return anchor?.closest<HTMLElement>(CONVERSATION_ROOT_SELECTOR) ?? document.body
}

/**
 * @returns every reviewed call whose card body is open right now, with its call id.
 */
function openCardBodies(root: HTMLElement, reviewByCallId: ReadonlyMap<string, ReviewRecord>): readonly CardBody[] {
  if (reviewByCallId.size === 0) return []
  const bodies: CardBody[] = []
  const rows = root.querySelectorAll<HTMLElement>(`[${CALL_ROW_ATTRIBUTE}]`)
  for (const row of rows) {
    const callId = row.getAttribute(CALL_ROW_ATTRIBUTE)
    if (callId === null || callId === '' || !reviewByCallId.has(callId)) continue
    const element = row.querySelector<HTMLElement>(BODY_SELECTOR)
    if (element === null) continue
    bodies.push({ callId, element })
  }
  return bodies
}

function isOwnReviewMutation(mutations: readonly MutationRecord[]): boolean {
  for (const mutation of mutations) {
    const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement
    if (target?.closest('[data-federated-review-inline]') !== null) continue
    let allOwn = mutation.addedNodes.length + mutation.removedNodes.length > 0
    for (const node of [...mutation.addedNodes, ...mutation.removedNodes]) {
      if (!(node instanceof Element) || !node.hasAttribute('data-federated-review-inline')) {
        allOwn = false
        break
      }
    }
    if (!allOwn) return false
  }
  return true
}

function sameBodies(left: readonly CardBody[], right: readonly CardBody[]): boolean {
  return left.length === right.length
    && left.every((body, index) =>
      body.callId === right[index]?.callId && body.element === right[index]?.element)
}

/**
 * Render every reviewed call's verdict inside its card.
 * @param props - the Session share and the plugin dictionary.
 * @returns the portals, which place themselves inside the tool cards.
 */
export function ToolReviewLayer({ sessionId, t }: ToolReviewLayerProps) {
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const [bodies, setBodies] = useState<readonly CardBody[]>([])
  const hasRunningCall = useCallback(
    () => conversationRoot(anchorRef.current).querySelector(RUNNING_CALL_SELECTOR) !== null,
    [],
  )
  const reviews = useSessionReviews(String(sessionId), hasRunningCall)
  const reviewByCallId = useMemo(() => {
    const map = new Map<string, ReviewRecord>()
    for (const review of reviews) {
      if (review.callId !== undefined && review.callId !== '') map.set(review.callId, review)
    }
    return map
  }, [reviews])

  // Only observe the active conversation container when at least one review exists
  // for this session, avoiding whole-document MutationObserver churn on idle or
  // unreviewed sessions.
  useEffect(() => {
    if (reviewByCallId.size === 0) {
      setBodies(current => (current.length === 0 ? current : []))
      return
    }
    const root = conversationRoot(anchorRef.current)
    let rafId: number | undefined
    let timerId: ReturnType<typeof setTimeout> | undefined
    const refresh = (): void => {
      rafId = undefined
      timerId = undefined
      const next = openCardBodies(root, reviewByCallId)
      setBodies(current => (sameBodies(current, next) ? current : next))
    }
    const schedule = (): void => {
      if (rafId !== undefined || timerId !== undefined) return
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(refresh)
      } else {
        timerId = setTimeout(refresh, 16)
      }
    }
    const observer = new MutationObserver((mutations) => {
      if (isOwnReviewMutation(mutations)) return
      schedule()
    })
    observer.observe(root, { childList: true, subtree: true })
    refresh()
    return () => {
      observer.disconnect()
      if (rafId !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      if (timerId !== undefined) clearTimeout(timerId)
    }
  }, [reviewByCallId])

  return (
    <>
      <span ref={anchorRef} hidden aria-hidden />
      {bodies.flatMap((body) => {
        const review = reviewByCallId.get(body.callId)
        if (review === undefined) return []
        return [createPortal(
          <ReviewStrip review={review} t={t} />,
          body.element,
          body.callId,
        )]
      })}
    </>
  )
}
