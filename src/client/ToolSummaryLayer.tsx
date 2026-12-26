/**
 * Conversation overlay layer that applies opt-in sidecar AI tool-call summaries
 * onto every rendered tool row across all Harnesses and all tools.
 *
 * Performance characteristics:
 * - Zero `MutationObserver` attached when this session has no summaries.
 * - Scoped to `[data-conversation-content]` rather than `document.body`.
 * - Mutations coalesced via `requestAnimationFrame` with feedback-loop filtering.
 * @module dsh-federated-harness/client/ToolSummaryLayer
 */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { useSessionToolSummaries, type ToolSummaryRecord } from './use-session-tool-summaries.ts'
import {
  CALL_ROW_ATTRIBUTE,
  isOwnToolSummaryMutation,
  reconcileToolSummaries,
} from './toolSummaryDom.ts'
import './ToolSummaryLayer.module.css'

export type ToolSummaryLayerProps =
  PropsRuntime<'conversation.input.left'>
  & PropsLocale<'federatedHarness'>

const CONVERSATION_ROOT_SELECTOR = '[data-conversation-content]'
const RUNNING_CALL_SELECTOR = `[${CALL_ROW_ATTRIBUTE}] [data-state="running"]`

function conversationRoot(anchor: HTMLElement | null): HTMLElement {
  return anchor?.closest<HTMLElement>(CONVERSATION_ROOT_SELECTOR) ?? document.body
}

/**
 * Decorate tool rows in the active conversation with sidecar AI summaries.
 * Renders only a hidden anchor span so it can scope observers to the transcript.
 */
export function ToolSummaryLayer({ sessionId }: ToolSummaryLayerProps) {
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const hadDecorationsRef = useRef(false)
  const hasRunningCall = useCallback(
    () => conversationRoot(anchorRef.current).querySelector(RUNNING_CALL_SELECTOR) !== null,
    [],
  )
  const { items } = useSessionToolSummaries(String(sessionId), hasRunningCall)

  const summaryByCallId = useMemo(() => {
    const map = new Map<string, ToolSummaryRecord>()
    for (const item of items) {
      if (item.callId !== '' && item.summary !== '') map.set(item.callId, item)
    }
    return map
  }, [items])

  useEffect(() => {
    const root = conversationRoot(anchorRef.current)
    if (summaryByCallId.size === 0) {
      if (hadDecorationsRef.current) {
        reconcileToolSummaries(root, summaryByCallId)
        hadDecorationsRef.current = false
      }
      return
    }

    let rafId: number | undefined
    let timerId: ReturnType<typeof setTimeout> | undefined
    const apply = (): void => {
      rafId = undefined
      timerId = undefined
      reconcileToolSummaries(root, summaryByCallId)
      hadDecorationsRef.current = true
    }
    const schedule = (): void => {
      if (rafId !== undefined || timerId !== undefined) return
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(apply)
      } else {
        timerId = setTimeout(apply, 16)
      }
    }

    const observer = new MutationObserver((mutations) => {
      if (isOwnToolSummaryMutation(mutations)) return
      schedule()
    })
    observer.observe(root, { childList: true, subtree: true })
    apply()
    return () => {
      observer.disconnect()
      if (rafId !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      if (timerId !== undefined) clearTimeout(timerId)
    }
  }, [summaryByCallId])

  return <span ref={anchorRef} hidden aria-hidden />
}
