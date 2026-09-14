# Agent Note: A projected call holds the product facts behind it

Status: implemented

English | [中文](2026-09-14-federated-harness-call-pairing.zh.md)

## Problem

Codex reports concurrent items. In the session that reported this, one command waited on DSH's approval, a second command started and completed, and only then did the first command's cell report completed. The projector wrote each product fact where it arrived: the second command's content opened a new Step, and the first command's result landed in whichever Step was open when its completion arrived — after that later assistant message.

The transcript then held `tool/result` events whose `tool/call` was written in an earlier Step (turn 8 step 26 against step 27, and six more pairs in that session). DSH's own session invariant rejects that shape: a tool result must find its call open in the same step. Every provider that rebuilds history also repairs it, on its own terms: `@earendil-works/pi-ai` inserts a `No result provided` result when it meets an assistant message while an earlier call is open, and then sends the product's real output as well. The Responses request carried two `function_call_output` items for one `call_id`, so the gateway answered `400 … Duplicate tool output for call_id: codex_exec-…`, and every DSH turn of that session failed before generating a token.

## Decision

`DshTurnProjector` holds one product fact until every call already on the transcript carries its result. While a call is open, `accept` queues assistant content, further tool starts, completions for calls it has not registered, and steered user messages; `publishStep` refuses to publish or roll the Step. A Step therefore closes only when the calls it declared are answered, and `toolCompleted` drains the queue the moment the last of them settles, so held facts open the next Step in the order the product reported them.

The terminal paths keep every fact: `finish` drains before it checks for a visible answer, and `fail` settles the calls the product never settled, then drains, then settles whatever the drained content started — a held batch still reaches an interrupted transcript. Live deltas, status, and model-retry rows never join the model surface and keep their own order.

## Consequences

A call and its result are adjacent in the model-visible history: no assistant message, further call, or user row appears between them, and each result stays in the Step its own call opened. The cost is timing, not content. Narration and commands that a product reports while an earlier call is open reach the transcript when that call settles, so a long-running command delays the durable rows behind it; its text deltas still stream while it waits, and the tool card it already opened keeps running.

A Step never holds two assistant messages — the client keeps only the last one per Step — so held content always opens the next Step rather than joining the published one. The rule is harness-agnostic: Codex and Claude Code both project through this class.

## Verification

`node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit` and `node node_modules/vitest/vitest.mjs run` pass (111 tests; the four `codex-model-probe` failures predate this change and reproduce with it stashed). `tests/projector.spec.ts` covers the overlapping-call order, the held steered message, and a failure that releases both; each new test fails when its hold is removed.
