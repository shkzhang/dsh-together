# Agent Note: A Codex file change explains why it needed approval

Status: implemented

English | [中文](2026-09-19-federated-harness-codex-file-change-reason.zh.md)

## Problem

A Codex file change that required approval left no explanation in the transcript. The installed app-server's `fileChange` item is exactly `{type,id,changes,status}` — `codex app-server generate-json-schema` on 0.153.4 confirms it — so the card could only list the changes, while the refusal that made Codex ask lived entirely in the transient approval prompt. Reproduced on a production Codex-routed session whose workspace holds `paper` as a symlink to a SynologyDrive directory outside the workspace: five file changes, three approvals reading "command failed; retry without sandbox?", and every edit card with no reason attached. Codex itself had concluded the cause in its own reasoning ("sandbox resolves symlinks, so the target is outside the workspace root"), but nothing carried that to the card.

## Decision

**The connection supplies what the item cannot state.** `item/fileChange/requestApproval` carries a `reason`; the protocol records it by native item id and hands the completed item a `CodexItemContext` holding that reason and the Session workspace. `codexToolCompleted` and `codexItemEvents` take the context and print explanation lines above the change list: the reported status when it is `failed` or `declined`, Codex's own reason, and every changed path whose real location lies outside the workspace. A change that needs no explanation keeps its previous byte-exact output, so only the unexplained cases change.

**The workspace bound is computed, not guessed.** Paths resolve through `realpathSync` down to their nearest existing ancestor, so a target that does not exist yet (an added file) still resolves, and a symlink that escapes the workspace is named as `path -> real`. At most five paths are listed before the rest are summarized. This is the fact behind the escalation: the sandbox resolves symlinks, so an in-workspace path can still be a write outside it.

## Alternatives considered

**Read a failure message from the app-server** is impossible: the item carries none, and the internal `PatchApplyEndEvent.stderr` never leaves the core. **Print only Codex's reason** repeats the sentence the approval prompt already showed; the actionable fact is which target left the workspace and where it really lives. **Blame the sandbox without resolving paths** would guess at a cause this connection can verify. **Render the note through the auto-approve review strip** would conflate a reviewer verdict with a product refusal, and needs a second host-to-client channel for text the tool result body already carries.

## Consequences

An escalated edit now explains itself in the card the user is looking at, and a declined or failed change states its status instead of showing only the change list. The projection stays display-only: nothing new is sent to Codex, no session event type is added, and the client is untouched — the text rides the tool result body, the same surface the reviewer strip already portals into. Tests cover the reason line, the escaping-path line with a real symlink fixture, the error flag on a declined change, the unchanged output for an in-workspace change, the no-workspace case, and the protocol wiring from approval request to emitted card.
