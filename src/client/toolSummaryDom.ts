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

const DISCLOSURE_ROW_SELECTOR = '[data-disclosure-row]'
const FEDERATED_ROW_SELECTOR = '[data-tool="federated-mcp"] > [class*="row"]'
const FILE_LINK_SELECTOR = '[class*="fileLink"]'
const SUMMARY_SELECTOR = '[class*="summary"]:not([class*="summarySuffix"])'
const SUMMARY_SUFFIX_SELECTOR = '[class*="summarySuffix"]'
const SEP_SELECTOR = '[class*="sep"]'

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

/**
 * Return true when every MutationRecord in a batch was produced solely by our
 * own summary badge insertions/updates, preventing MutationObserver feedback loops.
 */
export function isOwnToolSummaryMutation(mutations: readonly MutationRecord[]): boolean {
  for (const mutation of mutations) {
    if (mutation.type === 'attributes') {
      if (mutation.attributeName === SUMMARY_MODE_ATTRIBUTE
        || mutation.attributeName === SUMMARY_NODE_ATTRIBUTE
        || mutation.attributeName === NEEDS_SEP_ATTRIBUTE) {
        continue
      }
      return false
    }
    const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement
    if (target?.closest(`[${SUMMARY_NODE_ATTRIBUTE}]`) !== null) continue
    const touched = [...mutation.addedNodes, ...mutation.removedNodes]
    if (touched.length === 0) return false
    const allOwn = touched.every(node => node instanceof Element && node.hasAttribute(SUMMARY_NODE_ATTRIBUTE))
    if (!allOwn) return false
  }
  return true
}
