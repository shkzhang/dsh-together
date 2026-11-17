# Agent Note: separate Claude foreground settlement from background connection lifetime

Status: implemented

English | [中文](2026-11-11-federated-claude-background-lifetime.zh.md)

## Problem

Ending the SDK prompt stream at the first result closes CLI stdin after run-end. A Monitor can notify the native model later, when permission requests can no longer leave the CLI. Waiting for query EOF instead leaves DSH's foreground turn open. Result-text deduplication also removes the only final-phase event, and the mapper drops native task notifications. The [SDK-pin decision](2026-11-08-federated-claude-permission-channel.md) covers the earlier first-result shutdown but does not cover a new run after idle.

## Decision

One `ClaudeQuerySession` owns the serial SDK reader, prompt stream, subprocess cleanup and buffered output for each DSH session. Every result has a settlement event independent of text deduplication. A foreground result detaches its request and completes its projector without ending the input stream.

Background facts wait for an inbox continuation carrying that connection's identity. The new turn supplies projection, approval and cancellation contexts; permission callbacks never reuse a detached request. The continuation consumes already-delivered native input and sends no new prompt. Task-only updates need no assistant reply. Ordinary user prompts wait for both native idle and settlement of any preceding run before entering the connection, regardless of which arrives first. A route or permission change, incompatible connection settings, edit, cancellation, session disposal or plugin unload closes the affected connection and awaits SDK-reader and child-process completion. A stale wake cannot start another query or become a DSH model prompt.

Task membership snapshots retain replacement semantics verbatim instead of inferring activity from unordered task bookends. Task lifecycle frames and native task-notification text become standard context notices. Monitor startup remains its original tool-call/result pair; polls inside its command are not fabricated tool calls. Native notifications are not sent back to Claude.

## Alternatives considered

**Only upgrade the SDK.** Run-end still closes stdin after the prompt stream ends, before future Monitor notifications.

**Move input closure after query EOF.** Input and output can wait for each other indefinitely.

**Return early with the old callbacks.** Later output would write to a closed projector and approvals would use an expired turn.

## Consequences

Idle Claude sessions retain a managed process until an explicit lifecycle transition closes it. Background activity can open additional DSH turns. Failures stop the connection and report the error; unfinished tools are not automatically retried or rolled back. Process restarts do not reconstruct lost background work from native logs.

## Verification

The offline lifecycle cases cover first-result settlement with open input, later permissions in a new turn, native-notification delivery without a second prompt, task-only wakes, ordinary connection reuse, idle-before-result ordering, configuration replacement, concurrent callers, cancellation, background failures and disposal. Runtime cases cover valid and stale wakes, route switches and provider unload. The owner-local Monitor transcript snapshot reopens through the official v4 strict catalog. Restoring first-result input closure makes the open-input regression fail; admitting new input before the preceding result fails the ordering regression. Live Monitor/UI acceptance is not performed; this change is not deployed.
