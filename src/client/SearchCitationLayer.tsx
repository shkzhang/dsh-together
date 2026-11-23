/** Mount the search citation display fallback in the current conversation. */
import { useLayoutEffect, useRef } from 'react'
import { observeSearchCitations } from './searchCitationDom.ts'

/** Show an unavailable-source label only where an unresolved marker reached assistant prose. */
export function SearchCitationLayer({ label }: { readonly label: string }) {
  const anchor = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const root = anchor.current?.closest('[data-conversation-content]')
    if (root !== null && root !== undefined) return observeSearchCitations(root, label)
  }, [label])
  return <span ref={anchor} hidden aria-hidden />
}
