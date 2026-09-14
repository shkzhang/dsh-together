/**
 * Plugin replacement for the shipped user-message row: the same right-aligned
 * record — its attachments, the bubble, then copy and edit icon actions — plus
 * an editor that rewrites the message and sends it again through the selected
 * Harness. The row is registered over `conversation.chat.node` key `user`,
 * which is a keyed seat, so this component — not the shipped view — renders
 * every message the person wrote. It therefore draws the content blocks the
 * shipped record draws: images through the Conversation image slot, generic
 * files as file cards, and blocks with no arm of their own as JSON, so taking
 * the seat never costs the person part of their own message.
 * @module dsh-federated-harness/client/UserMessageRow
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  fileExtension, FileTypeIcon, fileSizeText, IconCheckOutline16, IconCopyOutline16, IconEditOutline16,
  JsonBlock, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MessageImageSource, UserMessageNode } from '@deepseek-ai/dsh-client-ui-conversation/client'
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

/** One durable content block of the message this row draws. */
type UserContentBlock = UserMessageNode['content'][number]

/** One attachment this row draws, in source order. */
type PresentedAttachment =
  | { readonly type: 'image'; readonly image: MessageImageSource }
  | { readonly type: 'file'; readonly name: string; readonly bytes: number }

/**
 * Split one user message into what this row draws and what it returns
 * untouched. `ContentBlockMap` is merge-extensible, so a block type no arm
 * here knows about is handed back rather than dropped.
 * @param content - Durable message content blocks.
 * @returns joined text, attachments in source order, and the blocks left over.
 */
export function userMessageParts(content: readonly UserContentBlock[]): {
  readonly text: string
  readonly attachments: readonly PresentedAttachment[]
  readonly rest: readonly UserContentBlock[]
} {
  const texts: string[] = []
  const attachments: PresentedAttachment[] = []
  const rest: UserContentBlock[] = []
  for (const block of content) {
    if (block.type === 'text') texts.push(block.text)
    else if (block.type === 'image') {
      attachments.push({ type: 'image', image: { attachment: block.attachment } })
    }
    else if (block.type === 'file') {
      const file = block.attachment
      attachments.push({ type: 'file', name: file.name, bytes: file.bytes })
    }
    else rest.push(block)
  }
  return { text: texts.join('\n\n'), attachments, rest }
}

/**
 * Render one user message with copy and edit actions.
 * @param props - node, injected command access, image slot, and locale.
 * @returns the attachments and bubble, or the inline editor while editing.
 */
export function UserMessageRow({ node, command, renderMessageImages, t }: UserMessageRowProps) {
  const parts = useMemo(() => userMessageParts(node.data.content), [node.data.content])
  const text = parts.text
  const compact = parts.attachments.length > 1
  const showBubble = text !== '' || parts.rest.length > 0
  const truncated = useCallback((total: number): string => t('message.truncated', { total }), [t])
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
      <div className={css.stack}>
        {parts.attachments.length === 0 ? null : (
          <div className={css.attachmentRow} data-message-attachments>
            {parts.attachments.map((attachment, index) => attachment.type === 'image'
              ? (
                <Fragment key={`image:${index}`}>
                  {renderMessageImages({ images: [attachment.image], align: 'end', compact })}
                </Fragment>
              )
              : (
                <span key={`file:${index}`} className={css.fileCard} title={attachment.name}>
                  <FileTypeIcon path={attachment.name} className={css.fileIcon} />
                  <span className={css.fileContent}>
                    <span className={css.fileName}>{attachment.name}</span>
                    <span className={css.fileMeta}>
                      {[fileExtension(attachment.name).toUpperCase().slice(0, 8), fileSizeText(attachment.bytes)]
                        .filter(Boolean).join(' ')}
                    </span>
                  </span>
                </span>
              ))}
          </div>
        )}
        {showBubble && (
          <div className={css.bubble}>
            {text}
            {parts.rest.map((block, index) => (
              <JsonBlock key={index} label={t('message.extraBlock')} payload={block} truncatedLabel={truncated} />
            ))}
          </div>
        )}
      </div>
      <div className={css.actions}>
        <Tooltip label={copied ? t('edit.copied') : t('edit.copy')}>
          <button
            type="button"
            className={css.action}
            aria-label={copied ? t('edit.copied') : t('edit.copy')}
            onClick={copy}
          >
            {copied ? <IconCheckOutline16 /> : <IconCopyOutline16 />}
          </button>
        </Tooltip>
        <Tooltip label={t('edit.action')}>
          <button
            type="button"
            className={css.action}
            aria-label={t('edit.action')}
            onClick={() => {
              setDraft(text)
              setEditing(true)
            }}
          >
            <IconEditOutline16 />
          </button>
        </Tooltip>
      </div>
    </div>
  )
}
