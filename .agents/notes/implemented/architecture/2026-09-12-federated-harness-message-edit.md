# Agent Note: Federated Harness message edit

Status: implemented

English | [中文](2026-09-12-federated-harness-message-edit.zh.md)

> Superseded by [Federated Harness drops its message edit](2026-09-15-federated-harness-drop-message-edit.md): the plugin no longer implements editing, so this note records a removed design.

## Problem

The last message a person writes is often the wrong one, and DSH had no way to send it again. Correcting it by hand means a new message beside the old one, so the transcript shows both versions and the model reads both. The Session log is append-only by design, and each product keeps its own native history, so an edit has to rewrite three views at once: the DSH surface, the transcript, and the native session.

## Decision

The plugin registers its own user row over `conversation.chat.node` key `user`: the shipped bubble plus an **Edit** action that opens an inline editor and submits `/harness edit <text>`. The command queues `pendingEdit` in the Session sidecar — the replacement text, the surface range the edited turn occupied, and the native identity of the turn being replaced — and the next turn consumes it.

One shape serves every route. The edited message is appended as an ordinary `user/message`, and one empty plugin node carries the surface replacement that drops the rows the rewritten turn produced. An empty `system/message` projects to no wire message, so the model reads the replacement once while the client keeps a normal user row. The DSH route appends that node in `agent/pre-step`, because the loop claims and appends its own input batch; the external routes append it through `DshTurnProjector.begin`, which owns both appends.

Each product then drops the native turn where its interface allows it. Codex reverts the thread (`thread/revert` with the replaced turn id). Claude Code resumes at the chain entry before the replaced prompt (`resumeSessionAt` with `resumeDropsTurn`), so the CLI forks past exactly that turn and refuses when the discarded range holds an entry the plugin never observed — a refusal resumes plainly and is logged rather than retried.

## Consequences

The log stays append-only: an edit adds a turn and a replacement, and nothing is rewritten in place. The transcript and the model-visible surface agree again, which needed one client fix: the chat assembler now builds no row for a Context whose start node a replacement covers, and drops the covered turn's closing rows with it. That fix lives on the local upstream branch `codex/hide-replaced-transcript-rows` (commits `18bbfa46f7` and `617dfcf026`).

A rewritten turn shows its `system-prompt` card again, because DSH repeats the request prompt whenever a replacement restarts the request series. A rewrite whose turn started the native session has no earlier chain entry to fork at, so Claude resumes the full session and keeps that turn; the transcript still drops it.

## Verification

Plugin typecheck and 75 Vitest cases pass, covering the edited message and replacement shape, the DSH route consuming a queued edit, the Claude truncation pair, the mapper's chain-entry tracking, and sidecar validation of the new identities. The client package passes its 425 cases, including two new assembler cases for covered rows and closing rows.

Live acceptance ran one session per route through the Web client with the profile's models. DSH (`deepseek-v4.1-flash`): the rewritten turn replaced its predecessor, and the session log held one replacement plus the new turn. Codex (`gpt-5.6-luna`): the edited row replaced the original, and asking which number it had been told returned the edited value, so the native thread had dropped the replaced turn. Claude Code (`deepseek-v4.1-flash`): after editing the second of two turns, the session answered that it had been told two numbers — three when the replaced turn survives — and the sidecar recorded `promptUuid`, `rewindToUuid`, and `lastUuid` for the next edit.
