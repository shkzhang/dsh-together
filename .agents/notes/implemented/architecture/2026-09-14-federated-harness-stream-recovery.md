# Agent Note: Federated Harness stream recovery

Status: implemented

English | [中文](2026-09-14-federated-harness-stream-recovery.zh.md)

## Problem

A Codex app-server can stop reporting while its turn keeps running: the process stays alive and its thread record keeps advancing, but DSH receives no further item events. A Session in that state publishes nothing new while the product keeps spending quota, and because the turn never settles, neither the transcript nor the DSH loop recovers on its own. Two defects produced that state. One native call reached the projector twice — the product's own item stream and the approval bridge both published its start — and the copy held behind the open call was replayed after that call's result, reopening an id nothing would ever answer. Every later fact was then withheld indefinitely. Stopping DSH additionally left the bound conversation's fate to process cleanup alone.

## Decision

One native call has one publisher. Providers publish `tool-started` from their own item stream, and the approval bridge no longer re-publishes it.

`DshTurnProjector` settles each native call once and refuses to reopen a settled id, so a duplicate or replayed start cannot create an unanswerable call. A call the product never answers is released with a visible error row once later facts prove the product moved on past it, which bounds an open call to `DEFAULT_STALLED_CALL_MS` unless a caller passes its own value.

`CodexAppServerProtocol` watches its own stream. After `codex.stallMs` of silence during a turn it reads the thread record through `thread/turns/list`, publishes the items DSH was never delivered — tracked as `<item id>:<start|done>` delivery keys — and settles the turn when that record already ended. `codex.streamAttempts` failed reads in a row raise `CodexStreamLostError` instead of waiting forever.

A lost stream reconnects. The provider spawns a fresh app-server, resumes the same thread, seeds it with the lost connection's delivery keys so nothing repeats, and follows the turn record until it ends, bounded by `codex.recoverDeadlineMs` and polled every `codex.recoverPollMs`.

Stopping DSH stops bound work. `HarnessProvider.dispose` interrupts and terminates every turn the provider still drives, and the runtime calls it when a provider's registration is disposed.

Local closure owns local settlement. `CodexAppServerProtocol.close()` resolves an unsettled turn as interrupted before returning, even when disposal clears the interrupt fallback timer and no native terminal can arrive. A terminal already received remains authoritative. Outstanding RPC requests are rejected, while provider cleanup waits for child exit. The runtime recognizes interruption before checking for successful completion, so pending tools receive interruption results and their steps close through failure cleanup.

A resumed Codex thread recovers only the unseen tail of its recent native history. Together reads recorded Codex assistant and tool ids from the DSH Session, then locates the last matching item in Codex order. A deferred confirmation can land last in DSH even though Codex emitted it before later work; DSH append order cannot establish the resume point. Without an overlap, Together skips catch-up rather than replaying an unverified prefix.

The overlap marks a suffix, not a list of holes to fill. A DSH assistant row can combine multiple native text items and retain only the last id, so replaying unknown ids before the overlap can repeat text. Tool calls already represented in DSH are not reopened, and unopened historical tools still in progress are not imported into the new turn.

## Alternatives considered

**Failing the turn on a timeout** is simpler, but a Codex turn legitimately runs for a long time and the thread record already holds the truth. Reading it keeps the answer instead of discarding it.

**Re-publishing the whole turn after a reconnect** would repeat facts the Session already shows. Delivery keys carry what a connection published, so a successor stays idempotent.

**A separate progress file for the catch-up cursor** would drift from the transcript that DSH actually replays. The Session log is the authority and already carries the native ids.

**Relying on process exit to stop Codex** leaves orphaned work whenever a child survives its parent. Disposal states the stop, and the record keeps whatever the turn had reached.

**Treating deliberate closure as stream loss** would reconnect work that disposal explicitly stopped. Local closure returns interruption instead; only unexpected stream loss enters recovery. Keeping the interrupt timer alive after closing transport would add needless delay to a result already known locally.

## Consequences

A quiet app-server costs one record read per `stallMs` while a turn runs. A long native tool is silent by nature, so a read is a catch-up that also proves liveness, not a failure; only reads that fail count toward the loss budget. A call released by the projector records a visible error row rather than a silently missing result. Sessions already stuck when this shipped stay stuck: the fix changes what the running process does with a stream, and cannot repair a log that never received the events.

## Verification

Focused tests cover the projector's replayed start and released call, protocol record catch-up, quiet-turn settlement and lost-stream failure, new-conversation precedence, the state store's legacy constructor, and seat and draft decisions. The catch-up fixture persists an old confirmation after newer progress and a tool result, then checks that only genuinely unread native items are emitted. Closure regressions cover direct close, interrupt followed immediately by close, pending start requests, preservation of native terminals, and provider disposal waiting for child exit without reconnecting. The built-plugin session replay check restores interrupted turns with pending tools through the official runtime's strict reader, including a fresh process, and verifies balanced tool and step events.
