# Agent Note: Federated Harness live attempts follow the client fold

Status: implemented

English | [中文](2026-09-18-federated-harness-live-attempt-lifecycle.zh.md)

## Problem

After the live-events migration a routed turn still streamed wrong: updates appeared at tool boundaries, thinking content and assistant text did not render as streaming, and the transcript reshuffled at turn end. The cause was a protocol mismatch, not missing data — the provider was already emitting text and reasoning deltas in real time.

The client never renders `agent/assistant-stream` frames directly. The session follow folds them (`ClientAssistantStream` in `dsh-session-controller`): a `start` frame opens one attempt pinned to one `(turn, step)`; its chunks become transient `assistant/live-chunk` rows rendered into that step's partial; the durable `assistant/message` of the **same** step and a later seq is **withheld** until the `end` frame names its seq (`outcome: committed`); a message of a different step publishes directly; an `end` whose seq is not pending, a `start` while an attempt is open or a settlement is pending, or a non-dense chunk index each force a **rebaseline** — transients discarded, view rebuilt from durable rows.

The projector opened **one live attempt per turn**: `start` at the first delta, `end` only in `finish()`. In any multi-message turn that meant: message 1's settled row withheld forever; message 2's deltas rendered into message 1's bubble (the attempt's step is frozen); message 2's settled row published beside it (duplicated text); and the turn-end `end` named the final message's seq — never the pending one — so every turn ended in a rebaseline. Reasoning additionally streamed as plain `text-delta` chunks (the projector had no reasoning channel), and the product's `tool_input` argument fragments were dropped entirely.

## Proposal

Make the projector emit the frame sequence the fold was designed for — the same shape the native DSH loop produces, one attempt per model message:

- **An attempt ends when its message publishes.** `publishStep()` commits the live attempt to the `assistant/message` it just appended (`liveCommittedSeq`), so the fold releases exactly that row; the next streamed fragment opens a fresh attempt carrying the then-current step. An attempt whose message never landed ends `abandoned` on failure, which the client renders as interrupted narration.
- **Fragments that arrive behind an open call wait for their step.** A delta or argument fragment seen while a native call still owes its result queues; the queue flushes after the call settles and the step advances, before the withhold drain publishes the message into that step — so the attempt's step always equals the step its message settles in.
- **Reasoning streams on the reasoning channel.** `assistant-delta` carries an optional `channel: 'reasoning'`, and the projector emits `reasoning-delta` chunks. Blocks index in first-write order (reasoning, then text, then each streaming call), matching the settled message's block order.
- **Tool arguments stream while the model writes them.** A new `tool-args-delta` event publishes `tool-call-delta` chunks — id is the projector's branded call id, name the DSH card name — into the same frame group as the message text; the settled tool-call block replaces them when the call schedules. ZCode feeds this from `model.streaming` `tool_input_start`/`tool_input_delta`.

The change is provider-neutral: Codex and Claude turns flow through the same projector, so their multi-message turns stop ending in rebaselines too.

## Decision detail

- **Why per-message and not per-step attempts:** the fold pairs an attempt with one durable settlement; a federated step can hold narration plus several calls, and one streamed message is exactly one settlement. The attempt id already encodes `(session, turn, step, revision)`, so a reopened attempt in the same step cannot collide.
- **Buffering, not reordering:** fragments could be assigned the next step's index eagerly, but the step a withheld message lands in is only known when the withhold queue drains; buffering to that moment costs nothing for sequential products (ZCode never streams a message while an earlier call runs) and keeps parallel products correct.
- **The settle-time duplicate is gone:** with the commit paired, the fold no longer publishes a later step's message beside a still-streaming earlier partial — the two symptoms (text popping at boundaries, end-of-turn reshuffle) share this one cause.
- **Codex reasoning stays as-is:** its reasoning items arrive settled, and streaming them would need a channel the product does not offer; the `channel` field is optional so existing providers are unchanged.

## Alternatives considered

**Emitting `end` frames without the commit pairing** (abandon per message): the fold would drop each partial and publish the durable row late — visible as flicker, and the withstood settlement still never releases.

**Driving the client from durable-only rows** (no live frames): what the timeline replay did; it is settle-time by construction and cannot stream.

**Teaching the fold to accept multi-message attempts:** the pairing rules encode real invariants of the native loop (one attempt, one settlement, dense indexes); loosening them in the shared API for one plugin's convenience is the wrong direction of change.

## Risks

- **The fold contract is read from the API package's implementation.** It is stable across the native loop's needs, but a future fold change would surface here as rebaselines again; the projector tests pin the frame sequence (starts/ends paired, dense indexes, commit seqs matching the appended messages) so drift fails loudly.
- **Products that interleave text after tool arguments** within one message would stream blocks out of settled order; ZCode writes reasoning → text → arguments, so first-write order holds. The block-index map would need message-boundary awareness if such a product appears.
