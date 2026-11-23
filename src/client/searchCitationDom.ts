/** Display fallback for search citation tokens without a source URL in the chat renderer. */
const CONVERSATION = '[data-conversation-content]'
const ASSISTANT = '[data-chat-flow-kind="assistant-step"]'
const NON_PROSE = 'a, code, pre, [contenteditable], [data-markdown-variant="compact"], [data-chat-group-part="reasoning"], [data-tool], [data-genui-surface]'
const SEARCH_CITATION = /\uE200cite\uE202turn\d+[a-z]+\d+(?:\uE202turn\d+[a-z]+\d+)*\uE201/gu

/**
 * Decorate complete search citations in assistant prose, including streamed and replayed rows.
 * The native source IDs are not URLs. Session content and existing links stay unchanged.
 * @param root - The conversation that owns the composer and transcript.
 * @param label - Localized replacement for one unavailable citation group.
 * @returns A disposer that disconnects the observer and restores the mounted text.
 */
export function observeSearchCitations(root: Element, label: string): () => void {
  const originals = new WeakMap<Text, { original: string; displayed: string }>()
  const eligible = (element: Element | null): boolean => element !== null
    && element.closest(CONVERSATION) === root
    && element.closest(ASSISTANT) !== null
    && element.closest(NON_PROSE) === null
  const apply = (node: Text): void => {
    const previous = originals.get(node)
    if (node.data === previous?.displayed) return
    originals.delete(node)
    if (!node.data.includes('\uE200cite\uE202') || !eligible(node.parentElement)) return
    const displayed = node.data.replace(SEARCH_CITATION, () => label)
    if (displayed === node.data) return
    originals.set(node, { original: node.data, displayed })
    node.data = displayed
  }
  const walk = (element: Element, visit: (node: Text) => void): void => {
    const walker = root.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    while (walker.nextNode() !== null) visit(walker.currentNode as Text)
  }
  const inspect = (node: Node): void => {
    if (!root.contains(node)) return
    if (node.nodeType === Node.TEXT_NODE) {
      apply(node as Text)
    } else if (node instanceof Element) {
      if (eligible(node)) walk(node, apply)
      else for (const row of node.querySelectorAll(ASSISTANT)) if (eligible(row)) walk(row, apply)
    }
  }
  inspect(root)
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'characterData') inspect(record.target)
      else for (const node of record.addedNodes) inspect(node)
    }
  })
  observer.observe(root, { subtree: true, childList: true, characterData: true })
  return () => {
    observer.disconnect()
    for (const row of root.querySelectorAll(ASSISTANT)) {
      walk(row, node => {
        const previous = originals.get(node)
        if (previous !== undefined && node.data === previous.displayed) node.data = previous.original
      })
    }
  }
}
