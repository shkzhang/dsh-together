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

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { AUTO_APPROVE_REVIEWS_ROUTE } from '../invocations.ts'
import { ReviewStrip, type ReviewRecord } from './ReviewStrip.tsx'

/** Props of the transcript layer: the composer seat's Session share and the dictionary. */
export type ToolReviewLayerProps =
  PropsRuntime<'conversation.input.left'>
  & PropsLocale<'federatedHarness'>

/** Delay between polls while a call or a verdict is still open. */
const POLL_INTERVAL_MS = 1_500

/** Delay between polls once nothing is running, so a late verdict still lands. */
const IDLE_POLL_INTERVAL_MS = 5_000

/** Attribute the shipped call row carries for every Tool call. */
const CALL_ROW_ATTRIBUTE = 'data-chat-call-id'

/** Card state that keeps the layer polling. */
const RUNNING_STATE = 'running'

/** Selector for the body a tool row's disclosure opens, keyed by its class name. */
const BODY_SELECTOR = '[class*="bodyWrap"]'

/** One open card body and the call it belongs to. */
interface CardBody {
  readonly callId: string
  readonly element: HTMLElement
}

function callRows(): readonly HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(`[${CALL_ROW_ATTRIBUTE}]`)]
}

/**
 * @returns every call whose card body is open right now, with its call id.
 */
function openCardBodies(): readonly CardBody[] {
  const bodies: CardBody[] = []
  for (const row of callRows()) {
    const callId = row.getAttribute(CALL_ROW_ATTRIBUTE)
    if (callId === null || callId === '') continue
    const element = row.querySelector<HTMLElement>(BODY_SELECTOR)
    if (element === null) continue
    bodies.push({ callId, element })
  }
  return bodies
}

/** @returns whether any rendered call is still running, so its verdict can change. */
function hasRunningCall(): boolean {
  for (const row of callRows()) {
    if (row.querySelector(`[data-state="${RUNNING_STATE}"]`) !== null) return true
  }
  return false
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
  const [bodies, setBodies] = useState<readonly CardBody[]>([])
  const [reviews, setReviews] = useState<readonly ReviewRecord[]>([])
  const reviewsRef = useRef(reviews)
  reviewsRef.current = reviews

  // The transcript owns the call rows, so the layer follows the document: rows
  // mount as turns stream in, and a card body exists only while it is open.
  useEffect(() => {
    let scheduled = false
    const refresh = (): void => {
      scheduled = false
      const next = openCardBodies()
      setBodies(current => (sameBodies(current, next) ? current : next))
    }
    const observer = new MutationObserver(() => {
      if (scheduled) return
      scheduled = true
      setTimeout(refresh, 0)
    })
    observer.observe(document.body, { childList: true, subtree: true })
    refresh()
    return () => { observer.disconnect() }
  }, [])

  // One request per tick carries every review of this Session, so an idle
  // transcript costs one slow poll and a running turn costs the fast one.
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async (): Promise<void> => {
      let next: readonly ReviewRecord[] | undefined
      try {
        const url = `${AUTO_APPROVE_REVIEWS_ROUTE}?sessionId=${encodeURIComponent(String(sessionId))}`
        const response = await fetch(url, { headers: { accept: 'application/json' } })
        if (response.ok) {
          const body = await response.json() as { reviews?: readonly ReviewRecord[] }
          next = body.reviews ?? []
        }
      } catch {
        // A failed poll is not a verdict; the next tick asks again.
      }
      if (cancelled) return
      if (next !== undefined) setReviews(next)
      const current = next ?? reviewsRef.current
      const open = hasRunningCall() || current.some(review => review.status === 'reviewing')
      timer = setTimeout(() => { void tick() }, open ? POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS)
    }
    void tick()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [sessionId])

  return (
    <>
      {bodies.flatMap((body) => {
        const review = reviews.find(candidate => candidate.callId === body.callId)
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
