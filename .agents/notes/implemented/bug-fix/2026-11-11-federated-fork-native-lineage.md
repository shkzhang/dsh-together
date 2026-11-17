# Agent Note: keep a seeded fork on its parent's native thread

Status: implemented

English | [中文](2026-11-11-federated-fork-native-lineage.zh.md)

## Problem

A conversation continued through DSH's fork — the same Claude Code route before and after — built a full `dsh.handoff.v2` envelope and started a second native Claude session. In `session-41cac269…` the fork inherited the parent's whole transcript, then handed off and bound `46a50a92…` while the parent thread `1236a544…` still held the same conversation.

The fork carries the parent's events but no sidecar of its own, and native bindings live only in the sidecar keyed by DSH session id. `preStep` already adopted the inherited `/harness` selection for such a Session, deliberately leaving `bindings` empty; the handoff rule then reads that empty map as "this product has never seen the conversation" and hands off.

## Decision

Before deciding the handoff, a seeded Session with no binding for the routed Harness looks for a unique parent binding whose last projected native item matches the inherited transcript and whose `projectedEvents` position does not exceed `inheritedEventCount`. The sidecar is validated against the id it records, not against the fork's id. A missing position or an earlier cut requires a handoff: steering can advance the native conversation without changing its last reply id. Failure cleanup records the final projected position, including accepted steering held behind unfinished tools.

Adopting also clears `handoffRequired`, so the first turn of the continued fork is the user's own message rather than a handoff prompt.

## Alternatives considered

**Always inherit the newest sidecar under the handoff root.** Two conversations in one workspace would pick each other's bindings; the fork-point comparison is what makes the choice evidence-based.

**Record the binding in the Session log so forks inherit it.** That needs a new durable event type every other build must tolerate; the sidecar plus the transcript's native ids answer the same question without a format change.

**Keep handing off whenever a fork has no sidecar.** That is the reported behavior: a second native session for the same Claude Code conversation, with a full envelope to read.

## Consequences

A fork that resumes its parent thread shares that thread with the parent Session: continuing both branches afterwards interleaves into one native conversation. A fork whose parent has since advanced past the fork point still hands off, so continuing the parent first costs the fork its in-place continuation.

## Verification

Runtime tests cover full-prefix continuation, earlier cuts, and steering edits with an unchanged native reply id. The steering case fails without the event-position check. Provider-failure coverage verifies that the saved position includes projection cleanup.
