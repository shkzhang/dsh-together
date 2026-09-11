/**
 * Plugin replacement for the shipped user-message row: the same right-aligned
 * bubble with a copy action, plus an edit control that rewrites the message and
 * sends it again through the selected Harness. The row is registered over
 * `conversation.chat.node` key `user`, which is a keyed seat, so this component
 * — not the shipped view — renders every message the person wrote.
 * @module dsh-federated-harness/client/UserMessageRow
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import css from './UserMessageRow.module.css'

/** Command access the owning plugin injects into this row. */
export interface UserMessageRowInjected {
  readonly command: (line: string) => Promise<boolean>
}

/** Runtime node props, injected command access, and the plugin's dictionaries. */
export type UserMessageRowProps =
  // `PropsRuntime` rather than the chat view alias: the alias also carries the
  // chat namespace's `t`, and this row translates through its own dictionary.
  PropsRuntime<'conversation.chat.node', 'user'>
  & InjectFace<UserMessageRowInjected>
  & PropsLocale<'federatedHarness'>

/** How long the copy action shows its confirmation. */
const COPIED_MS = 1_200

/**
 * Text of one user message, with a count for blocks this row cannot draw.
 * @param content - Message content blocks.
 * @returns Display text and the number of non-text blocks.
 */
export function userMessageParts(content: readonly unknown[]): {
  readonly text: string
  readonly attachments: number
} {
  const parts: string[] = []
  let attachments = 0
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const entry = block as { readonly type?: unknown; readonly text?: unknown }
    if (entry.type === 'text' && typeof entry.text === 'string') parts.push(entry.text)
    else attachments += 1
  }
  return { text: parts.join('\n\n'), attachments }
}

/**
 * Render one user message with copy and edit actions.
 * @param props - node, injected command access, and locale.
 * @returns the bubble, or its inline editor while editing.
 */
export function UserMessageRow({ node, command, t }: UserMessageRowProps) {
  const parts = useMemo(() => userMessageParts(node.data.content), [node.data.content])
  const text = parts.attachments === 0
    ? parts.text
    : [parts.text, t('attachment.count', { count: parts.attachments })].filter(Boolean).join('\n\n')
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(text)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const area = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    if (editing) area.current?.focus()
  }, [editing])

  const copy = useCallback((): void => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true)
      setTimeout(() => { setCopied(false) }, COPIED_MS)
    }).catch(() => { /* a denied clipboard keeps the last state */ })
  }, [text])

  const submit = useCallback((): void => {
    void (async () => {
      setBusy(true)
      setError(null)
      try {
        await command(`/harness edit ${draft}`)
        setEditing(false)
      } catch (reason: unknown) {
        setError(reason instanceof Error ? reason.message : String(reason))
      } finally {
        setBusy(false)
      }
    })()
  }, [command, draft])

  if (editing) {
    return (
      <div className={css.row}>
        <div className={css.editor}>
          <textarea
            ref={area}
            className={css.textarea}
            value={draft}
            aria-label={t('edit.action')}
            onChange={event => { setDraft(event.target.value) }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setEditing(false)
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submit()
            }}
          />
          {error === null ? null : <span className={css.error}>{error}</span>}
          <div className={css.editorActions}>
            <button
              type="button"
              className={css.cancel}
              disabled={busy}
              onClick={() => {
                setEditing(false)
                setError(null)
                setDraft(text)
              }}
            >
              {t('edit.cancel')}
            </button>
            <button
              type="button"
              className={css.send}
              disabled={busy || draft.trim() === ''}
              onClick={submit}
            >
              {t('edit.send')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className={css.row}>
      <div className={css.bubble}>{text}</div>
      <div className={css.actions}>
        <button type="button" className={css.action} onClick={copy}>
          {copied ? t('edit.copied') : t('edit.copy')}
        </button>
        <button
          type="button"
          className={css.action}
          onClick={() => {
            setDraft(text)
            setEditing(true)
          }}
        >
          {t('edit.action')}
        </button>
      </div>
    </div>
  )
}
