# Agent Note: keep Claude subagent permission callbacks off the parent transcript

Status: implemented

English | [中文](2026-11-15-federated-claude-subagent-permissions.zh.md)

## Problem

Claude permission callbacks identify subagents with `details.agentID`, while SDK messages identify their sidechain with `parent_tool_use_id`. Opening every permission request as a parent tool call leaves subagent calls unanswered there: the mapper sends their results to the sidechain. The projector withholds later parent output until its stalled-call detector synthesizes failures, even when Claude has already completed the tools successfully.

## Decision

Only permission callbacks without `agentID` mark and emit a parent `tool-started`. Subagent requests still acquire the current turn and use its approval, question and cancellation services. Their native messages remain sidechain events, and the parent `Agent` call waits only for its own result. This rule is independent of whether the permission callback arrives before or after the subagent message.

The [SDK pin](2026-11-08-federated-claude-permission-channel.md), [question bridge](2026-11-09-federated-claude-askquestion-bridge.md) and [connection lifetime](2026-11-11-federated-claude-background-lifetime.md) retain their separate responsibilities.

## Alternatives considered

**Increase the stall timeout.** The sidechain result never answers the fabricated parent call, so a longer timeout extends the blockage.

**Skip subagent approvals.** Event ownership does not grant execution authority. Removing approvals changes the user's permission policy without repairing result pairing.

## Consequences

Subagent tools do not become independent parent tool cards. Their sidechain activity remains available to its existing consumer. Permission mode, question answers, denial and cancellation semantics are unchanged. Existing sessions and already-loaded projectors are not rewritten or repaired by this source change.

## Verification

`tests/claude-session-lifecycle.spec.ts` composes the real provider callback, SDK reader, mapper and projector with an in-memory SDK transport. Both callback/message orders leave no unanswered parent calls, retain the sidechain result and publish the parent's answer without a timer. The assembled Session passes strict catalog replay and transcript snapshots. Additional cases retain approval, denial, questions in normal and bypass modes, and permission cancellation. These are offline checks, not deployed UI acceptance.
