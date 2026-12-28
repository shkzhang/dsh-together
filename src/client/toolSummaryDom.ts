/**
 * Pure, React-safe DOM decorator that injects sidecar AI tool-call summaries
 * into any rendered DSH tool row (`[data-chat-call-id]`) without mutating
 * React-owned text nodes or breaking clickable file links / error states.
 * @module dsh-federated-harness/client/toolSummaryDom
 */
import type { ToolSummaryRecord } from '../tool-summary-store.ts'

export const CALL_ROW_ATTRIBUTE = 'data-chat-call-id'
export const SUMMARY_NODE_ATTRIBUTE = 'data-federated-tool-summary'
export const SUMMARY_MODE_ATTRIBUTE = 'data-federated-tool-summary-mode'
export const NEEDS_SEP_ATTRIBUTE = 'data-federated-needs-sep'

export const THINK_SUMMARY_NODE_ATTRIBUTE = 'data-federated-think-summary'
export const THINK_SUMMARY_MODE_ATTRIBUTE = 'data-federated-think-summary-mode'
export const THINK_SUMMARY_PREFIX_ATTRIBUTE = 'data-federated-think-prefix'
export const THINK_SUMMARY_TEXT_ATTRIBUTE = 'data-federated-think-text'

const DISCLOSURE_ROW_SELECTOR = '[data-disclosure-row]'
const FEDERATED_ROW_SELECTOR = '[data-tool="federated-mcp"] > [class*="row"]'
const HEADER_ROW_SELECTOR = `${DISCLOSURE_ROW_SELECTOR}, ${FEDERATED_ROW_SELECTOR}`
const FILE_LINK_SELECTOR = '[class*="fileLink"]'
const SUMMARY_SELECTOR = '[class*="summary"]:not([class*="summarySuffix"])'
const SUMMARY_SUFFIX_SELECTOR = '[class*="summarySuffix"]'
const SEP_SELECTOR = '[class*="sep"]'
const ASSISTANT_STEP_KEY_PATTERN = /^\d+:assistant-step(\d+):(\d+)$/u
const NON_ROW_ANCESTOR_SELECTOR = '[data-chat-group-part="response"], [data-chat-flow-kind="user"], [class*="thinkBody"], pre, code, p, svg, table, blockquote'
const NON_ROW_CONTAINER_SELECTOR = '[data-chat-group-part="response"], [data-chat-flow-kind="user"], [class*="thinkBody"], pre, code, p, svg, table, blockquote, h1, h2, h3, h4, h5, h6'
const TOOL_ROW_DESCENDANT_SELECTOR = `[${CALL_ROW_ATTRIBUTE}], [data-tool="federated-mcp"]`
const THINK_ROW_SELECTOR = '[data-variant="think"]'

function findTargetHeaderRow(callRow: HTMLElement): HTMLElement | null {
  if (callRow.querySelector('[data-tool="federated_handoff"]') !== null) return null
  return callRow.querySelector<HTMLElement>(DISCLOSURE_ROW_SELECTOR)
    ?? callRow.querySelector<HTMLElement>(FEDERATED_ROW_SELECTOR)
}

function clearHeaderRow(headerRow: HTMLElement): void {
  const existing = headerRow.querySelector<HTMLElement>(`[${SUMMARY_NODE_ATTRIBUTE}]`)
  if (existing !== null) existing.remove()
  if (headerRow.hasAttribute(SUMMARY_MODE_ATTRIBUTE)) {
    headerRow.removeAttribute(SUMMARY_MODE_ATTRIBUTE)
  }
}

/**
 * Reconcile sidecar tool-call summaries onto every matching `[data-chat-call-id]`
 * row inside `root`. Idempotent: unchanged rows trigger zero DOM writes.
 */
export function reconcileToolSummaries(
  root: ParentNode,
  summaryByCallId: ReadonlyMap<string, ToolSummaryRecord>,
): void {
  if (summaryByCallId.size === 0) {
    for (const decorated of root.querySelectorAll<HTMLElement>(`[${SUMMARY_MODE_ATTRIBUTE}]`)) {
      clearHeaderRow(decorated)
    }
    return
  }

  const callRows = root.querySelectorAll<HTMLElement>(`[${CALL_ROW_ATTRIBUTE}]`)
  for (const callRow of callRows) {
    const callId = callRow.getAttribute(CALL_ROW_ATTRIBUTE)
    const record = callId !== null && callId !== '' ? summaryByCallId.get(callId) : undefined
    const headerRow = findTargetHeaderRow(callRow)
    if (headerRow === null) continue
    if (record === undefined || record.summary === '') {
      clearHeaderRow(headerRow)
      continue
    }

    const fileLink = headerRow.querySelector<HTMLElement>(FILE_LINK_SELECTOR)
    const nativeSummary = headerRow.querySelector<HTMLElement>(SUMMARY_SELECTOR)
    const mode: 'append' | 'replace' = fileLink !== null ? 'append' : 'replace'
    const needsSep = mode === 'replace'
      && nativeSummary === null
      && headerRow.querySelector(SEP_SELECTOR) === null
      && headerRow.closest('[data-tool="federated-mcp"]') === null

    if (headerRow.getAttribute(SUMMARY_MODE_ATTRIBUTE) !== mode) {
      headerRow.setAttribute(SUMMARY_MODE_ATTRIBUTE, mode)
    }

    let badge = headerRow.querySelector<HTMLElement>(`:scope > [${SUMMARY_NODE_ATTRIBUTE}]`)
    const nativeText = nativeSummary?.textContent?.trim() ?? ''
    const tooltip = nativeText !== '' && nativeText !== record.summary ? nativeText : record.summary

    if (badge === null) {
      badge = (headerRow.ownerDocument ?? document).createElement('span')
      badge.setAttribute(SUMMARY_NODE_ATTRIBUTE, mode)
      badge.textContent = record.summary
      badge.title = tooltip
      if (needsSep) badge.setAttribute(NEEDS_SEP_ATTRIBUTE, 'true')

      const suffix = headerRow.querySelector<HTMLElement>(SUMMARY_SUFFIX_SELECTOR)
      if (mode === 'append' && fileLink !== null && fileLink.parentElement === headerRow) {
        fileLink.insertAdjacentElement('afterend', badge)
      } else if (nativeSummary !== null && nativeSummary.parentElement === headerRow) {
        nativeSummary.insertAdjacentElement('afterend', badge)
      } else if (suffix !== null && suffix.parentElement === headerRow) {
        headerRow.insertBefore(badge, suffix)
      } else {
        headerRow.appendChild(badge)
      }
      continue
    }

    if (badge.getAttribute(SUMMARY_NODE_ATTRIBUTE) !== mode) {
      badge.setAttribute(SUMMARY_NODE_ATTRIBUTE, mode)
    }
    if (badge.textContent !== record.summary) {
      badge.textContent = record.summary
    }
    if (badge.title !== tooltip) {
      badge.title = tooltip
    }
    if (needsSep) {
      if (!badge.hasAttribute(NEEDS_SEP_ATTRIBUTE)) badge.setAttribute(NEEDS_SEP_ATTRIBUTE, 'true')
    } else if (badge.hasAttribute(NEEDS_SEP_ATTRIBUTE)) {
      badge.removeAttribute(NEEDS_SEP_ATTRIBUTE)
    }
  }
}

function clearThinkHeaderRow(headerRow: HTMLElement): void {
  const existing = headerRow.querySelector<HTMLElement>(`:scope > [${THINK_SUMMARY_NODE_ATTRIBUTE}]`)
  if (existing !== null) existing.remove()
  if (headerRow.hasAttribute(THINK_SUMMARY_MODE_ATTRIBUTE)) {
    headerRow.removeAttribute(THINK_SUMMARY_MODE_ATTRIBUTE)
  }
}

/**
 * Parse a DSH `data-chat-node-key` for an `assistant-step` node
 * (`conversationContextKey('assistant-step', `${turn}:${step}`)`).
 */
export function parseAssistantStepKey(nodeKey: string): { readonly turn: number; readonly step: number } | undefined {
  const match = ASSISTANT_STEP_KEY_PATTERN.exec(nodeKey)
  if (match === null) return undefined
  const turn = Number.parseInt(match[1]!, 10)
  const step = Number.parseInt(match[2]!, 10)
  if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(step)) return undefined
  return { turn, step }
}

/**
 * Reconcile sidecar thinking-block summaries onto settled `[data-variant="think"]`
 * disclosure rows inside `assistant-step` seats, displaying `已思考 XXXX` (zh) or
 * `Thought XXXX` (en). Leaves streaming rows (`data-state="running"`) untouched.
 * Idempotent: unchanged rows trigger zero DOM writes.
 */
export function reconcileThinkingSummaries(
  root: ParentNode,
  summaryByKey: ReadonlyMap<string, ToolSummaryRecord>,
): void {
  if (summaryByKey.size === 0) {
    for (const decorated of root.querySelectorAll<HTMLElement>(`[${THINK_SUMMARY_MODE_ATTRIBUTE}]`)) {
      clearThinkHeaderRow(decorated)
    }
    for (const orphan of root.querySelectorAll<HTMLElement>(`[${THINK_SUMMARY_NODE_ATTRIBUTE}]`)) {
      orphan.remove()
    }
    return
  }

  const seats = root.querySelectorAll<HTMLElement>('[data-chat-node-key]')
  for (const seat of seats) {
    const nodeKey = seat.getAttribute('data-chat-node-key')
    if (nodeKey === null || nodeKey === '') continue
    const parsed = parseAssistantStepKey(nodeKey)
    if (parsed === undefined) continue

    const thinkRows = seat.querySelectorAll<HTMLElement>('[data-variant="think"]')
    let index = 0
    for (const thinkRoot of thinkRows) {
      const currentIndex = index
      index += 1
      const headerRow = thinkRoot.querySelector<HTMLElement>(DISCLOSURE_ROW_SELECTOR)
      if (headerRow === null) continue

      // Never replace live streaming thinking preview.
      if (thinkRoot.getAttribute('data-state') === 'running') {
        clearThinkHeaderRow(headerRow)
        continue
      }

      const key = `think:${parsed.turn}:${parsed.step}:${currentIndex}`
      const record = summaryByKey.get(key)
      if (record === undefined || record.summary === '') {
        clearThinkHeaderRow(headerRow)
        continue
      }

      const prefix = record.locale === 'zh' ? '已思考' : 'Thought'
      const fullLabel = `${prefix} ${record.summary}`
      const nativeText = headerRow.querySelector<HTMLElement>('[class*="summaryText"], [class*="summary"]')
        ?.textContent?.trim() ?? ''
      const tooltip = nativeText !== '' && nativeText !== record.summary ? nativeText : fullLabel

      if (headerRow.getAttribute(THINK_SUMMARY_MODE_ATTRIBUTE) !== 'replace') {
        headerRow.setAttribute(THINK_SUMMARY_MODE_ATTRIBUTE, 'replace')
      }

      let badge = headerRow.querySelector<HTMLElement>(`:scope > [${THINK_SUMMARY_NODE_ATTRIBUTE}]`)
      if (badge === null) {
        const doc = headerRow.ownerDocument ?? document
        badge = doc.createElement('span')
        badge.setAttribute(THINK_SUMMARY_NODE_ATTRIBUTE, 'replace')
        badge.title = tooltip

        const prefixEl = doc.createElement('span')
        prefixEl.setAttribute(THINK_SUMMARY_PREFIX_ATTRIBUTE, 'true')
        prefixEl.textContent = prefix

        const textEl = doc.createElement('span')
        textEl.setAttribute(THINK_SUMMARY_TEXT_ATTRIBUTE, 'true')
        textEl.textContent = record.summary

        badge.append(prefixEl, textEl)
        headerRow.appendChild(badge)
        continue
      }

      if (badge.getAttribute(THINK_SUMMARY_NODE_ATTRIBUTE) !== 'replace') {
        badge.setAttribute(THINK_SUMMARY_NODE_ATTRIBUTE, 'replace')
      }
      if (badge.title !== tooltip) {
        badge.title = tooltip
      }
      const prefixEl = badge.querySelector<HTMLElement>(`:scope > [${THINK_SUMMARY_PREFIX_ATTRIBUTE}]`)
      if (prefixEl !== null && prefixEl.textContent !== prefix) {
        prefixEl.textContent = prefix
      }
      const textEl = badge.querySelector<HTMLElement>(`:scope > [${THINK_SUMMARY_TEXT_ATTRIBUTE}]`)
      if (textEl !== null && textEl.textContent !== record.summary) {
        textEl.textContent = record.summary
      }
    }
  }
}

export interface ToolSummaryMutationImpact {
  readonly tools: boolean
  readonly thinking: boolean
  readonly wakeTools: boolean
  readonly wakeThinking: boolean
}

const NO_MUTATION_IMPACT: ToolSummaryMutationImpact = {
  tools: false,
  thinking: false,
  wakeTools: false,
  wakeThinking: false,
}

function isOwnBadgeElement(node: Node): boolean {
  return node instanceof Element
    && (node.hasAttribute(SUMMARY_NODE_ATTRIBUTE) || node.hasAttribute(THINK_SUMMARY_NODE_ATTRIBUTE))
}

function isOwnMutationRecord(mutation: MutationRecord): boolean {
  if (mutation.type === 'attributes') {
    return mutation.attributeName === SUMMARY_MODE_ATTRIBUTE
      || mutation.attributeName === SUMMARY_NODE_ATTRIBUTE
      || mutation.attributeName === NEEDS_SEP_ATTRIBUTE
      || mutation.attributeName === THINK_SUMMARY_MODE_ATTRIBUTE
      || mutation.attributeName === THINK_SUMMARY_NODE_ATTRIBUTE
      || mutation.attributeName === THINK_SUMMARY_PREFIX_ATTRIBUTE
      || mutation.attributeName === THINK_SUMMARY_TEXT_ATTRIBUTE
  }
  const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement
  if (target?.closest(`[${SUMMARY_NODE_ATTRIBUTE}], [${THINK_SUMMARY_NODE_ATTRIBUTE}]`) !== null) return true
  if (mutation.addedNodes.length === 0 && mutation.removedNodes.length === 0) return false
  for (let i = 0; i < mutation.addedNodes.length; i += 1) {
    if (!isOwnBadgeElement(mutation.addedNodes[i]!)) return false
  }
  for (let i = 0; i < mutation.removedNodes.length; i += 1) {
    if (!isOwnBadgeElement(mutation.removedNodes[i]!)) return false
  }
  return true
}

/**
 * Return true when every MutationRecord in a batch was produced solely by our
 * own summary badge insertions/updates, preventing MutationObserver feedback loops.
 */
export function isOwnToolSummaryMutation(mutations: readonly MutationRecord[]): boolean {
  for (const mutation of mutations) {
    if (!isOwnMutationRecord(mutation)) return false
  }
  return true
}

/**
 * Classify a MutationObserver batch so streaming prose, code blocks, user
 * messages, expanded thinking bodies, and live running thinking previews
 * trigger zero DOM scans or polling wakes.
 */
export function classifyToolSummaryMutations(mutations: readonly MutationRecord[]): ToolSummaryMutationImpact {
  let tools = false
  let thinking = false
  let wakeTools = false
  let wakeThinking = false

  for (const mutation of mutations) {
    if (isOwnMutationRecord(mutation)) continue

    if (mutation.type === 'attributes') {
      const target = mutation.target instanceof Element ? mutation.target : null
      if (target === null) continue
      if (mutation.attributeName === 'data-state') {
        if (target.getAttribute('data-variant') === 'think') {
          thinking = true
          wakeThinking = true
        } else if (target.closest(`[${CALL_ROW_ATTRIBUTE}]`) !== null) {
          tools = true
          wakeTools = true
        }
      }
      if (tools && thinking && wakeTools && wakeThinking) break
      continue
    }

    if (mutation.type !== 'childList') continue
    const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement
    if (target === null) continue

    // Fast O(1) skip for prose responses, user bubbles, expanded reasoning bodies, and code/markdown leaves.
    if (target.closest(NON_ROW_ANCESTOR_SELECTOR) !== null) continue

    const headerRow = target.closest(HEADER_ROW_SELECTOR)
    if (headerRow !== null) {
      if (headerRow.closest(`[${CALL_ROW_ATTRIBUTE}]`) !== null) {
        tools = true
        wakeTools = true
      } else {
        const thinkRoot = headerRow.closest(THINK_ROW_SELECTOR)
        if (thinkRoot !== null && thinkRoot.getAttribute('data-state') !== 'running') {
          thinking = true
        }
      }
      if (tools && thinking && wakeTools && wakeThinking) break
      continue
    }

    const insideToolRow = target.closest(`[${CALL_ROW_ATTRIBUTE}]`) !== null
    const insideThinkRow = !insideToolRow && target.closest(THINK_ROW_SELECTOR) !== null

    for (let i = 0; i < mutation.addedNodes.length; i += 1) {
      const node = mutation.addedNodes[i]
      if (!(node instanceof Element)) continue
      if (node.hasAttribute(CALL_ROW_ATTRIBUTE) || node.getAttribute('data-tool') === 'federated-mcp') {
        tools = true
        wakeTools = true
      }
      if (node.getAttribute('data-variant') === 'think') {
        thinking = true
        wakeThinking = true
      }
      if (node.hasAttribute('data-disclosure-row')) {
        if (insideToolRow) {
          tools = true
          wakeTools = true
        } else if (insideThinkRow) {
          thinking = true
        }
      }
      if (node.firstElementChild === null || node.matches(NON_ROW_CONTAINER_SELECTOR)) continue
      if (!tools) {
        if (node.querySelector(TOOL_ROW_DESCENDANT_SELECTOR) !== null
          || (insideToolRow && node.querySelector(DISCLOSURE_ROW_SELECTOR) !== null)) {
          tools = true
          wakeTools = true
        }
      }
      if (!thinking) {
        if (node.querySelector(THINK_ROW_SELECTOR) !== null) {
          thinking = true
          wakeThinking = true
        } else if (insideThinkRow && node.querySelector(DISCLOSURE_ROW_SELECTOR) !== null) {
          thinking = true
        }
      }
      if (tools && thinking && wakeTools && wakeThinking) break
    }

    if (!thinking) {
      for (let i = 0; i < mutation.removedNodes.length; i += 1) {
        const node = mutation.removedNodes[i]
        if (!(node instanceof Element)) continue
        if (node.getAttribute('data-variant') === 'think'
          || (node.firstElementChild !== null
            && !node.matches(NON_ROW_CONTAINER_SELECTOR)
            && node.querySelector(THINK_ROW_SELECTOR) !== null)) {
          thinking = true
          break
        }
      }
    }

    if (tools && thinking && wakeTools && wakeThinking) break
  }

  if (!tools && !thinking && !wakeTools && !wakeThinking) return NO_MUTATION_IMPACT
  return { tools, thinking, wakeTools, wakeThinking }
}
