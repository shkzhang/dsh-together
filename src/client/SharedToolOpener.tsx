/**
 * Performs the shared DSH tool requests an external harness queued through
 * the federated MCP server: polls the host route for this Session and opens
 * each file in the right sidebar. Renders nothing.
 * @module dsh-federated-harness/client/SharedToolOpener
 */

import { useEffect, useRef } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

const REQUESTS_ROUTE = '/federated-harness/api/shared-tools/requests'
const POLL_INTERVAL_MS = 3000

/** Props: the composer seat's Session share and the sidebar-right opener. */
export interface SharedToolOpenerProps extends PropsRuntime<'conversation.input.left'> {
  /** Opens a `dsh-resource://` address in the right sidebar. */
  readonly openResource: (address: string) => void
}

interface QueuedRequest {
  readonly id: number
  readonly kind: string
  readonly sessionId: string
  readonly path: string
}

/**
 * Poll the shared-tool queue of this Session and open what arrived.
 * @param props - Session share and the sidebar-right opener.
 * @returns nothing rendered.
 */
export function SharedToolOpener(props: SharedToolOpenerProps) {
  const openResource = useRef(props.openResource)
  openResource.current = props.openResource
  const sessionId = String(props.sessionId ?? '')
  useEffect(() => {
    if (sessionId === '') return
    let cursor = 0
    const timer = setInterval(() => {
      void fetch(`${REQUESTS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}&since=${String(cursor)}`)
        .then(async response => response.ok ? await response.json() as { requests?: QueuedRequest[] } : undefined)
        .then(body => {
          for (const request of body?.requests ?? []) {
            if (request.id > cursor) cursor = request.id
            if (request.kind === 'open-file') {
              // 绝对路径走 absolute 作用域（按原样打开）；相对路径挂到会话工作区。
              const address = request.path.startsWith('/')
                ? `dsh-resource://file/absolute/${request.path.slice(1).split('/').map(encodeURIComponent).join('/')}`
                : `dsh-resource://file/session/${encodeURIComponent(sessionId)}/${request.path}`
              openResource.current(address)
            }
          }
        })
        .catch(() => { /* the next interval retries */ })
    }, POLL_INTERVAL_MS)
    return () => { clearInterval(timer) }
  }, [sessionId])
  return null
}
