# Agent Note: one tool call has one rendering — a `tool/call` row repeats the advertisement it continues

Status: implemented

English | [中文](2026-11-08-federated-tool-call-advertisement-parity.zh.md)

## Cause

A federated Session stopped loading with `SessionFormatError: tool/call claude:call_… does not match one advertised tool call`. The v4 reader pairs every `tool/call` row with the `tool-call` block of the assistant message that advertised it and requires name and argument text to be identical.

The Claude adapter produced the two halves from two different renderings. The assistant message carried the product's own view — native name `Bash`, `JSON.stringify(input, null, 2)` arguments — while the tool event carried the DSH view the projector built from `dshToolCall` — name `bash`, compact arguments. The projector then wrote the row from the event, so the log stored both spellings of one call. Every affected Session was unreadable: 119 calls across the Claude-routed turns of `session-bb8b8cb2…`, and no other Session in the installation had a claude call at all, which is why it surfaced only there.

The ZCode and Codex adapters were unaffected for a reason worth recording: their assistant messages carry prose only, so their calls are advertised by the projector itself from the tool event — one source, therefore one rendering.

## Decision

The advertisement is authoritative. `DshTurnProjector` records the name and argument text of every `tool-call` block it publishes and writes the `tool/call` row from that record, so the row cannot disagree with the message above it whatever the product reported separately. The Claude adapter renders both halves from one `dshToolCall` result and serializes the block's arguments with `JSON.stringify`, the same rendering the row uses; a card still shows the DSH tool name and normalized arguments, and the model history carries that same call.

`scripts/repair-advertised-calls.mjs` repairs logs already written: it rewrites each advertisement to the rendering its `tool/call` row settled on — the DSH tool name and compact arguments, which is what every other Session in this installation stores — and refuses to replace a log unless the shipped session-format catalog reads the result back. The original is kept beside it.

## Verification

`tests/projector.spec.ts` projects a call whose event rendering disagrees with its advertisement and then reopens the Session through the shipped catalog with `recovery: 'strict', validation: 'current'`; without the projector change the stored row keeps the event's rendering. The Claude mapping test pins the single rendering on both halves. Full suite, typecheck and build pass. The real log repaired here was revalidated to 2802 events, and only `tool-call` block name/argument text changed — call ids, row order, and every other row are byte-identical.
