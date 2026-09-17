# Agent Note: Federated Harness drops its message edit

Status: implemented

English | [中文](2026-09-15-federated-harness-drop-message-edit.zh.md)

## Problem

`/harness edit` queued a surface replacement in the Session sidecar and applied it on the following turn. The queued entry named an absolute surface range — `startSeq`, `endSeq`, and the shadowed seqs — captured when the command ran, and only a turn that ran to completion cleared it. A turn that failed after the replacement landed, such as one whose upstream Codex stream disconnected, kept the entry, and the next turn replayed a range the surface no longer held. DSH rejects that append (`surface replace: start seq 83 not found in surface`), so every later turn failed the same way and the Session stopped accepting work.

The range could never be replayed safely. A positional replacement consumes the surface positions it covers and puts its own event there, so a landed replacement invalidates its own range by design, and `Session.append` documents rejecting an invalid positional replacement. A durable cross-turn queue over that operation survives only by re-checking the range against the current surface before it applies.

## Decision

The plugin no longer implements message editing. `/harness edit`, the user-row override that offered the Edit action, `src/edit.ts`, the `pendingEdit` sidecar field, the projector's `replaceRange`, and the `clearsEdit` option on the binding write are all removed; the plugin appends only.

Removing the feature was chosen over guarding the queue, because the feature needed machinery it did not pay for. No DSH release this plugin targets exposes a core edit service, so the whole edit lived in plugin state across turns, and each external Harness had to offer a native way to drop the replaced turn. Its value did not cover that: after tool calls a rewritten turn leaves the model without the calls it already made, so an edit mostly rewrote context the model still needed, and correcting a message through the prompt is cheaper.

The compatibility seam stays. The router still reads `ctx.get('messageEdit')` and forwards `replacesTurnId`, `replacesPromptUuid`, and `rewindToUuid` when a DSH-owned edit reports one, and the providers keep their native truncation paths (Codex `thread/revert`; Claude `resumeSessionAt` with `resumeDropsTurn`).

A sidecar written while the feature existed still loads: `pendingEdit` is ignored rather than rejected, so a queue entry an older build left behind cannot fail a turn, and the key disappears the next time that Session's state is written.

## Consequences

The plugin writes no surface replacements at all, so it holds no range that can go stale.

Correcting the last message is no longer a product affordance: the shipped user row renders that message with Copy alone, and a wrong message is corrected by prompting. Native truncation is now reached only by a DSH-owned edit, so it is dormant on current builds.

Two limitations that existed only for this feature left the README: a surface replacement no longer needs the local upstream client patch to hide the rows it covers, and the Claude first-turn truncation limit now describes the DSH-owned path alone. That last limit stays documented, because the provider code it describes is still live.

## Verification

`node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`, 117 Vitest cases, and `node scripts/build.mjs` pass. `tests/runtime.spec.ts` covers a DSH-routed turn the plugin leaves entirely to the loop, and a stubbed core-edit service whose pending edit still forwards both Claude identities; `tests/state.spec.ts` asserts a sidecar carrying `pendingEdit` loads and drops the key.
