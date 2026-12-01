# Agent Note: Bounded handoff back to native DSH

Status: implemented

English | [中文](2026-11-13-federated-native-handoff.zh.md)

## Problem

External turns append assistant and tool results to the shared DSH timeline without necessarily creating a native request header. The native pressure check needs that header, so the first request after a switch can exceed the context window before automatic compaction runs. Recovery is insufficient when its summarization request replays the same oversized prefix; legacy Claude image results serialized as Base64 text make that prefix particularly large.

An external handoff envelope alone does not fix native continuation: DSH derives model input from its Session surface, not from the exported document. The [federated runtime](../architecture/2026-09-10-federated-harness-runtime.md) and [v2 carrier strategies](../architecture/2026-09-22-handoff-v2-modes.md) remain the owners of shared projection and envelope behavior.

## Decision

On a return from an external Harness, the router measures history before downstream pressure listeners. The checkpoint budget is capped by live `summaryBudgetTokens` and by room in the selected destination model, when its adapter declares a window. The estimate reserves existing system and tool definitions, incoming input, output, and room for first-request prompt and tool updates. History already within budget is unchanged. Larger history uses the same strategy resolver as external targets: `summary` asks the bound source session, `auto` prefers fresh notes, and `notes` or `minimal` avoids a source-summary request. A missing external source, source failure, or timeout uses the deterministic digest rather than asking the DSH model to substitute. A binding ahead of a rewound Session cannot author the brief. Old failed transitions whose sidecar lost its last-source marker recover that marker only from the last visible federated assistant message.

An isolated `BasicCompactionEngine` subclass supplies that envelope as its summary with `auto: false`. The official transaction owns locking, tool pairing, the shrink check, durable replacement events, and replay; the application's automatic compaction service is not replaced. No synthetic step precedes the first native step. The checkpoint retains the transcript file reference, prioritizes unanswered user corrections over the older brief, and meters its body with the singleton token meter. Official checkpoint framing is additional input. The system head and current admitted input remain native-loop responsibilities, and all original events stay in the log.

DSH 0.2.2-rc.5 exposes no per-turn switch for its automatic compactor. Together's public `llm/stream` middleware rejects `purpose: compaction` for the matching Session and turn signal while an external turn runs downstream admission, or while the first native request owns a handoff. The host can still record an attempted transaction and apply its model-free pruning, but it does not send the blocked summary to an adapter. Manual and ordinary native compaction keep their existing policy, including any model-specific native headroom settings.

Source-summary failure permits a bounded fallback, but user cancellation and checkpoint rejection stop native admission. They do not silently restore the oversized request. The source connection closes after preparation, including failure paths. Native checkpoints use file paths rather than injecting the external federated MCP server.

## Alternatives considered

**Rely on native overflow recovery.** It runs too late for a headerless first request, and a full-prefix summary can exceed the window itself. The plugin reduces external history before that policy executes.

**Write only a summary card or change future image projection.** A card appends context instead of replacing it. Sanitizing future images does not repair already-persisted oversized histories.

**Implement a second replacement transaction or replace the main compaction service.** Either duplicates durable lifecycle and pairing rules or changes the application's ordinary automatic policy. The isolated engine customizes only summary preparation.

## Consequences

Native continuation follows the same live handoff settings as external switching and can recover existing oversized histories without rewriting their original events. Small histories incur no extra summary request. Large-history replacement changes the model prefix and can lose earlier provider cache reuse; the checkpoint is bounded and the transcript export is tail-capped, so older details require the original Session log. A checkpoint that cannot fit its required reference or fails the official shrink check stops the turn instead of bypassing compaction.

## Verification

Focused tests cover headerless and old-header histories, all strategies, a smaller destination, oversized new input, an unavailable external source, automatic summary blocking, ordinary DSH pressure, cancellation, and strict Session replay. The built-plugin replay script exercises native admission ordering and cold reopen with official DSH modules and fake providers. Production installation and real-model acceptance are separate checks.
