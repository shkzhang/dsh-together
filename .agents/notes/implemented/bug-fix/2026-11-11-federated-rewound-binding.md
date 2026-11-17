# Agent Note: drop a native binding the rewound log can no longer show

Status: implemented

English | [中文](2026-11-11-federated-rewound-binding.zh.md)

## Problem

A rewrite/version feature can restore an earlier snapshot of a Session log in place. The federated sidecar survives that restore, so it still names a native thread whose turns the restored log no longer contains; the next external turn would continue a conversation DSH cannot replay, and the product's own state and the DSH transcript drift apart. The observed case restored `session-41cac269…` from 1883 events back to 996, leaving the Claude binding pointing at turns 4–16 that the log had dropped.

## Decision

A binding records the DSH log position (`session.seq`) it was last written at. Before routing a turn, a binding whose recorded position is beyond the current log was rewound out of band: the plugin drops it, marks the Session as owing a handoff, and hands off on that turn. A log that merely grew keeps its binding, so ordinary continuation is unaffected.

The check is a position comparison rather than a search for the binding's native ids, because a native chain entry may legitimately never appear as its own projected row (a tool result carries no assistant message), and treating "not found" as stale would abandon healthy threads.

## Alternatives considered

**Match the binding's `lastUuid` against the transcript.** A chain entry can be a message the projection never renders, so a healthy Session would look stale.

**Keep the binding and let the product continue.** The native thread already holds turns the restored log dropped, so the next prompt answers a conversation the user cannot see.

**Restore the sidecar alongside the log.** The rewrite plugin owns its own snapshots and does not know this sidecar; depending on it would couple two plugins through a private file.

## Consequences

A rewound Session continues in a fresh native conversation instead of the thread it dropped, so the product re-reads a handoff brief once. Bindings written before this field existed carry no position and are treated as current.

## Verification

`hands off again when an out-of-band rewind moved the log below the binding` fails on the previous rule with no `handoffPath` and passes here; the surrounding runtime, lifecycle, task-roster and projection suites pass with typecheck and the built entry.
