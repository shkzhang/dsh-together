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
import { THINKING_SUMMARY_TOOL_NAME } from '../invocations.ts'
import {
  useSessionToolSummaries,
  wakeSessionToolSummaries,
  type ToolSummaryRecord,
} from './use-session-tool-summaries.ts'
import {
  CALL_ROW_ATTRIBUTE,
  classifyToolSummaryMutations,
  reconcileThinkingSummaries,
  reconcileToolSummaries,
} from './toolSummaryDom.ts'
import './ToolSummaryLayer.module.css'

export type ToolSummaryLayerProps =
  PropsRuntime<'conversation.input.left'>
  & PropsLocale<'federatedHarness'>

const CONVERSATION_ROOT_SELECTOR = '[data-conversation-content]'
const RUNNING_ACTIVITY_SELECTOR = `[${CALL_ROW_ATTRIBUTE}] [data-state="running"], [data-variant="think"][data-state="running"], [data-streaming="true"]`

function conversationRoot(anchor: HTMLElement | null): HTMLElement {
  return anchor?.closest<HTMLElement>(CONVERSATION_ROOT_SELECTOR) ?? document.body
}

/**
 * Decorate tool rows and settled thinking rows in the active conversation with
 * sidecar AI summaries. Renders only a hidden anchor span so it can scope
 * observers to the transcript.
 */
export function ToolSummaryLayer({ sessionId }: ToolSummaryLayerProps) {
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const hadToolDecorationsRef = useRef(false)
  const hadThinkingDecorationsRef = useRef(false)
  const hasRunningActivity = useCallback(
    () => conversationRoot(anchorRef.current).querySelector(RUNNING_ACTIVITY_SELECTOR) !== null,
    [],
  )
  const sessionKey = String(sessionId)
  const { enabled, items, summarizeThinking } = useSessionToolSummaries(sessionKey, hasRunningActivity)

  const { toolSummaryByCallId, thinkingSummaryByKey } = useMemo(() => {
    const toolMap = new Map<string, ToolSummaryRecord>()
    const thinkingMap = new Map<string, ToolSummaryRecord>()
    for (const item of items) {
      if (item.callId === '' || item.summary === '') continue
      if (item.toolName === THINKING_SUMMARY_TOOL_NAME) {
        if (summarizeThinking) thinkingMap.set(item.callId, item)
      } else {
        toolMap.set(item.callId, item)
      }
    }
    return { toolSummaryByCallId: toolMap, thinkingSummaryByKey: thinkingMap }
  }, [items, summarizeThinking])

  useEffect(() => {
    const root = conversationRoot(anchorRef.current)
    const hasTools = toolSummaryByCallId.size > 0
    const hasThinking = thinkingSummaryByKey.size > 0
    if (!hasTools && !hasThinking) {
      if (hadToolDecorationsRef.current) {
        reconcileToolSummaries(root, toolSummaryByCallId)
        hadToolDecorationsRef.current = false
      }
      if (hadThinkingDecorationsRef.current) {
        reconcileThinkingSummaries(root, thinkingSummaryByKey)
        hadThinkingDecorationsRef.current = false
      }
      if (!enabled) return
    }

    let rafId: number | undefined
    let timerId: ReturnType<typeof setTimeout> | undefined
    let pendingTools = false
    let pendingThinking = false
    const flush = (runTools: boolean, runThinking: boolean): void => {
      if (runTools && (hasTools || hadToolDecorationsRef.current)) {
        reconcileToolSummaries(root, toolSummaryByCallId)
        hadToolDecorationsRef.current = hasTools
      }
      if (runThinking && (hasThinking || hadThinkingDecorationsRef.current)) {
        reconcileThinkingSummaries(root, thinkingSummaryByKey)
        hadThinkingDecorationsRef.current = hasThinking
      }
    }
    const apply = (): void => {
      rafId = undefined
      timerId = undefined
      const runTools = pendingTools
      const runThinking = pendingThinking
      pendingTools = false
      pendingThinking = false
      flush(runTools, runThinking)
    }
    const schedule = (runTools: boolean, runThinking: boolean): void => {
      if (runTools) pendingTools = true
      if (runThinking) pendingThinking = true
      if (!pendingTools && !pendingThinking) return
      if (rafId !== undefined || timerId !== undefined) return
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(apply)
      } else {
        timerId = setTimeout(apply, 16)
      }
    }

    const observer = new MutationObserver((mutations) => {
      const impact = classifyToolSummaryMutations(mutations)
      if (enabled && (impact.wakeTools || (summarizeThinking && impact.wakeThinking))) {
        wakeSessionToolSummaries(sessionKey)
      }
      const needTools = hasTools && impact.tools
      const needThinking = hasThinking && impact.thinking
      if (needTools || needThinking) schedule(needTools, needThinking)
    })
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-state'],
    })
    if (hasTools || hasThinking) schedule(hasTools || hadToolDecorationsRef.current, hasThinking || hadThinkingDecorationsRef.current)
    return () => {
      observer.disconnect()
      if (rafId !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      if (timerId !== undefined) clearTimeout(timerId)
    }
  }, [enabled, sessionKey, summarizeThinking, toolSummaryByCallId, thinkingSummaryByKey])

  return <span ref={anchorRef} hidden aria-hidden />
}
