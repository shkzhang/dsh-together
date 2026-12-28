/**
 * Forward the active DSH UI locale (`document.documentElement.lang`) to Host
 * HTTP routes so sidecar features (tool summaries, approval reviewer) match
 * the visible DSH language even when Desktop Electron defaults `Accept-Language`
 * to `en-US` and `locale.preference` is automatic.
 * @module dsh-federated-harness/client/client-locale-header
 */
import { CLIENT_LOCALE_HEADER } from '../invocations.ts'

/** Return `{ 'x-dsh-locale': lang }` when the document declares an active language. */
export function clientLocaleHeaders(): Record<string, string> {
  if (typeof document === 'undefined') return {}
  const lang = document.documentElement?.lang?.trim()
  if (lang === undefined || lang === '') return {}
  return { [CLIENT_LOCALE_HEADER]: lang }
}
