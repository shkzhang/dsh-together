# Agent Note: Native facts and verified shared-tool results

Status: implemented

English | [中文](2026-12-02-native-observation-projection.zh.md)

## Problem

Native Harnesses own their execution, while DSH owns approvals and the durable conversation. Losing structured failures, task observations or original shared-tool results makes the DSH view incomplete. Guessing from prose or executing a tool again to recover its card can misidentify a result or repeat a side effect.

## Decision

Root and configured-member terminal failures use one classifier. Structured provider codes, HTTP status and causes determine stable `FEDERATED_HARNESS_*` categories; an aggregate's first error remains the turn's cause. Actual DSH cancellation stays aborted. Classification never schedules another native turn. Raw provider objects remain live causes rather than serialized failure fields.

Native plans and successful task tools write observed `todo/write` snapshots to their owning Session. They neither execute `todo_write` nor schedule work. Unsupported states do not become completed tasks. Incremental task IDs persist in the Session's sidecar directory under a hash of the Harness and native session ID. A new binding cannot reuse another thread's IDs, and restoration alone does not publish an old list.

The shared-tool bridge saves each admitted execution's original tool, arguments, content and metadata before releasing its text response. An unpredictable UUID marker identifies that durable receipt. The reader checks the executing Session and turn; an atomic owner-file claim assigns the result to one destination call. Direct calls also require matching tool names and arguments. Wrappers retain their native row and receive display-only pairs for each verified execution. Repeated completion does not publish another card.

Root and native-child results use standard tool events. Configured members retain the replay-only activity mechanism described in [member activity](2026-11-30-member-activity.md). A successful MCP response does not acknowledge GUI rendering. Missing markers, malformed receipts or unsupported blocks preserve the native output; no text-similarity fallback guesses metadata. Presentation does not execute tools again or bypass their approval chain.

## Alternatives considered

Matching the first output line is ambiguous when tools return identical text. Relying on MCP metadata assumes every native client returns it. A renderer-specific presenter fallback cannot preserve arbitrary plugin content. New required Session event types would make unmodified official readers reject the log, so receipts remain plugin-owned sidecars and projected results use existing event types.

## Consequences

The result marker is visible to the native client, and receipts consume storage alongside Session sidecars. A client that omits the marker cannot recover the specialized card. Member views requiring child slots keep their plain-row fallback. Cold Session replay retains projected attachments and metadata without rereading receipts; old records are not rewritten. The [reference](../../../../docs/README.md#troubleshooting) owns supported formats, paths and failure codes.
