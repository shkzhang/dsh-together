# Agent Note: The approval verdict lives in the tool card

Status: implemented

English | [中文](2026-09-13-federated-harness-tool-verdict.zh.md)

## Problem

The reviewer's verdict rendered as a transcript row of its own beside the call, so a call and the decision about it read as two unrelated entries. A person following a turn wants the order the call happened in: the card, then the decision, then the output. Three facts blocked that placement. A gate decides before its call reaches the Session log, so its ask carried no arguments — the reviewer denied a `web_fetch` the user had explicitly asked for — and no `callId` a card could match. No public client slot renders content inside a tool row's expanded body: `tool.call.toolview` is keyed, and a key registration *replaces* the shipped card, so an added strip would mean reimplementing Bash, Web, Read, and every other shipped view.

## Decision

**One additive upstream child slot (authorized patch).** `tool.call.detail` is a `single` child of the `tool-call` chat node, rendered at the head of the shipped row's expanded body — above the argument and output sections. `ToolCallTree` renders it with the same owner currency the atomic view receives and publishes the node through a React context; `ToolRow` and the Bash card consume it there, so no shipped toolview needed a new prop. A contributed detail counts as body content, which keeps a row whose only section is a verdict expandable. Touched files, all under `packages/client/ui-tool/src/client`: `contract/slots.ts`, `apply.ts`, `tool/detail-context.ts`, `tool/ToolCallTree.tsx`, `tool/components/ToolRow.tsx`, `tool/toolviews/bash-sample.tsx`.

**The plugin fills the slot.** `ToolReviewDetail` registers `tool.call.detail`, asks `/api/federated-harness/auto-approve/reviews` for the call's verdict by `callId` (falling back to the exact action text), and renders `自动审批` with the state, risk, reviewer model, and rationale. A running call polls once a second (40 attempts); a settled call answers once, because its verdict is already on record. A call the reviewer never saw renders nothing, and the previous `federated-review` chat row is gone.

**The gate hands over what it knows.** `tools/pre-execute` passes `callId` and the serialized arguments (`actionText`, bounded) into the same reviewer, so a gated ask now carries the action under review and an id the card can match; `authorize` returns the reviewer's rationale, which the tool layer returns to the model as the denial reason.

**The reviewer reads authorization evidence.** Each review now carries up to twelve conversation lines (400 characters each) and the Session's last four settled verdicts, framed as untrusted evidence rather than instructions. Codex's Guardian builds its prompt from the same material — conversation transcript, previous reviews, and the user's own authorization — because a reviewer without the user's request cannot tell a step toward it from an action nothing authorized. The observed difference: without evidence the same `web_fetch` was denied as "not justified by a stated task"; with it, approved as "a reversible, read-only network request explicitly requested by the user".

## Consequences

The verdict reads where the call is, in call order, and the tool card carries no second entry. Costs: every tool call mounts one small component that fetches once after settling, a running call polls, and each review sends the reviewer model a bounded excerpt of the conversation the main model already sends to the same provider. The upstream seam is additive — a child slot plus one render site and its context — so an official slot with the same purpose can replace it without touching the plugin's renderer.

## Verification

Plugin: typecheck, build, and 99 cases pass (new coverage for `actionText`, the gate's ask carrying arguments and evidence, and `reviewEvidence` bounds). Upstream `packages/client/ui-tool`: 308 cases pass, including the new slot test that asserts the detail lands inside the expanded body. Live in the Web client on the DSH route (`deepseek-v4.1-flash`, auto-approval preset): the card's strip showed `审查中… gpt-5.6-luna` → `已批准 … 理由: … explicitly requested by the user …`, the same call was denied before the evidence change, a rerun was approved after it, and the transcript listed no separate review row.
