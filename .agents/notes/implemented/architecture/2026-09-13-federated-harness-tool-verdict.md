# Agent Note: The approval verdict lives in the tool card, on unmodified DSH

Status: implemented

English | [中文](2026-09-13-federated-harness-tool-verdict.zh.md)

## Problem

The reviewer's verdict rendered as a transcript row of its own beside the call, so a call and the decision about it read as two unrelated entries. Official DSH exposes no slot inside a tool row's expanded body: `tool.call.toolview` is keyed, and a key registration *replaces* the shipped card, so an added strip would mean reimplementing Bash, Web, Read, and every other shipped view. The preset chip is the same story — its glyphs come from a closed table keyed by preset value (`read-only`, `workspace-write`, `danger-full-access`) inside `ui-conversation`, with no registration point — so a preset a plugin answers for renders as a bare label.

An earlier revision patched DSH for both: a new `tool.call.detail` child slot in `packages/client/ui-tool`, and a `registerPermissionGlyph` export in `packages/client/ui-conversation`. The user reverted those patches: this project ships a plugin, the plugin must work on the released DSH, and upstream edits need explicit permission each time.

## Decision

**Decorate the rows DSH already rendered.** Two layers mount in the composer's `conversation.input.left` seat — a slot the shipped client offers, rendered for every open Session. The layers draw nothing of their own and reach the two places through anchors the shipped renderers publish on purpose:

- `ToolReviewLayer` reads `data-chat-call-id` on each call row (the attribute `ui-tool` also keys its own tests on), `data-state` on the card, and the `bodyWrap` element the row's disclosure opens. It asks `/api/federated-harness/auto-approve/reviews?sessionId=…` once per tick — one request covers the Session's whole review list — matches records by call id, and portals each verdict into the matching card body. The strip carries `order: -1` so it sits above the call's input/output card, which keeps the order the call happened in: call, decision, result.
- `PresetGlyphLayer` reads the preset's own display text from the same `permissions` projection the chip renders, then inserts the shield glyph before the matching label in the preset menu and in the chip trigger, and withdraws it when another preset is selected.

**Polling follows the turn, not the clock.** The review poll runs at 1.5s while a call is running or a verdict is still `reviewing`, and drops to 5s when nothing is open, so an idle transcript costs one slow request and a running gated call is never late.

**Degradation is silence, never damage.** Both layers only edit rows that exist; when a future DSH release renames an anchor, the decoration disappears and the rest of the plugin — routing, gating, reviews, the refusal reason the model receives — keeps working. The layers never insert a transcript row of their own.

**One stylesheet, one class prefix.** The plugin's own bundler used to prefix CSS-module classes with a constant (`dsh-federated-`), so `.row` in `UserMessageRow.module.css` and `.row` in `AutoApprovePanel.module.css` collided and the transcript row's `align-items: flex-end` leaked into the settings panel, pushing every field into a narrow right-hand column. The prefix now carries the stylesheet's own name, and the panel renders as one full-width column.

## Consequences

The verdict reads where the call is, the preset reads like the built-in modes, and nothing in either requires a patched DSH. The cost is a documented coupling: the decorations depend on `data-chat-call-id`, `data-state`, `bodyWrap`, `itemLabel`/`triggerLabel`, and `role="menuitem"` surviving in the shipped client, and React re-renders can drop an injected node, which the layers rebuild on the next observation. Review state stays read-only for the transcript: it arrives over the plugin's own control route, so a replayed Session shows the verdict recorded for that call rather than a second copy in the log.

## Verification

Plugin typecheck, build, and 99 cases pass. Live on a checkout of official DSH — the only upstream change present is the accepted assembler display fix on `codex/drop-replaced-rows` — DSH route with `deepseek-v4.1-flash` and the auto-approval preset: the settings panel renders single-column with full-width fields; the permission menu shows `自动审批` with the injected shield and no `（Flash）` suffix; a gated `web_fetch` produced `审查中… gpt-5.6-luna` → `已批准 … 理由: …` inside the call's own card, with the strip as the card body's first child and the input/output card after it.
