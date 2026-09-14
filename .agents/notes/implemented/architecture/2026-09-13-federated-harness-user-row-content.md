# Agent Note: presenting a user message's content in the plugin's own row

Status: implemented

English | [中文](2026-09-13-federated-harness-user-row-content.zh.md)

## Problem

The plugin's user row registers on the `user` key of `conversation.chat.node`, which is a keyed seat, so it renders every message the person wrote. It joined the `type === 'text'` blocks into the bubble and counted every other block as one `［N 个附件］` text. Images and files therefore never appeared: a message carrying one PNG left a count line in the transcript while its durable image block and stored bytes stayed intact.

## Decision

The row draws the record it took over the way the shipped `MessageItem` draws it. Text goes into the bubble. `image` goes to `renderMessageImages`, which `PropsRuntime` already hands down through the owner props and which renders the `conversation.message.images` seat — the shipped thumbnail, gallery, and lightbox — with the same single-image and compact multi-attachment choice as the shipped row. `file` becomes the shipped file card: `FileTypeIcon`, the name, the extension, and `fileSizeText`. `ContentBlockMap` is merge-extensible, so a block no arm here claims (reasoning, tool-call, and any type a later plugin adds) is shown through `JsonBlock` instead of being swallowed, which also retires the count text that called every such block an attachment.

Copy and edit became icon actions (`IconCopyOutline16`, `IconCheckOutline16`, `IconEditOutline16`) on the shipped message chrome's rhythm — a 28px hit target around a 15px glyph — with the label carried by `Tooltip` and `aria-label` from the plugin's own dictionaries. The inline editor therefore starts from the message text alone rather than the text plus a count line, so `/harness edit` receives the replacement the person meant.

## Impact

- `attachment.count` leaves both dictionaries; `message.extraBlock` and `message.truncated` arrive in its place.
- Only the row the plugin replaced changes. The `steering` key stays unregistered, so pending and steering bubbles keep their shipped rendering.
- Images keep resolving through `uiConversation.imageUrl`, the Conversation-owned per-session authorization cache; the row adds no read path of its own and takes no runtime dependency on `ui-attachment`.

## Verification

`node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit` passes, and `node node_modules/vitest/vitest.mjs run` passes 112 tests, three of them in `tests/user-message-row.spec.ts`: an image beside text, a generic file's card fields, and a block no arm claims. The live row is the built `lib/client.js`; its bundle carries `renderMessageImages`, `data-message-attachments`, and the three icon imports with no `attachment.count` entry left. Visual confirmation in a Web session is the remaining check, and it is the person's to make on a message they send.
