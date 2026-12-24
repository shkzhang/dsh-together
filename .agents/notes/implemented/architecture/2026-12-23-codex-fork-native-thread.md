# Agent Note: Codex-native fork for seeded DSH branches

Status: implemented

English | [中文](2026-12-23-codex-fork-native-thread.zh.md)

## Problem

A DSH fork copies the parent's Session prefix into a new seeded Session, but the sidecar has no binding yet. Together's inherited-binding path matched only the `lastUuid`/`promptUuid` recorded by Claude. Codex bindings carry neither, so every Codex fork missed that check and ran a full `federated_handoff` summarize/deliver round before starting a new native thread. The fork eventually worked, but paid an extra model call and could lose detail in the summary.

Simply reusing the parent Codex thread is not a valid fix: parent and branch would become two writers of one native thread and could read each other's later turns.

## Decision

When a seeded Session's first external turn selects Codex and the inherited prefix ends exactly at a completed/blocked turn whose last recorded assistant is a final `federated/codex` answer with no trailing native tool call, Together forks the parent's Codex thread through that answer:

1. Resolve the parent binding by matching the DSH-visible native message id against `event_msg/item_completed` rows in sibling Codex rollouts (the same log `thread/fork` itself reads). One id maps to one turn id; conflicting evidence or missing files fall back.
2. Call Codex app-server `thread/fork` with `threadId`, the inclusive `lastTurnId`, workspace, and the selected model — never a prompt. The returned thread must be a new id and not name another source.
3. Persist that new id in the fork's own sidecar (no `turnId` yet) and run the turn against it. The parent thread and binding stay untouched; both sessions can continue independently.

Anything else falls back to the existing path: a non-final/last-assistant cut, a missing or ambiguous rollout, a failed fork RPC (warned and swallowed unless the signal aborted), an older Codex without `lastTurnId`, or a provider without `forkThread` all continue to hand off. Claude's existing same-thread inheritance is unchanged.

`HarnessProvider.forkThread` is an optional capability next to `compactThread`. The Codex implementation uses the existing utility transport with a bounded deadline; the helper only returns identity facts.

## Alternatives considered

- **Reuse the parent's native thread** (Claude's current behavior): risks cross-talk and writer conflicts when both sessions continue; rejected.
- **Re-implement a Codex rollout copy in the plugin**: duplicates Codex storage and risks an inconsistent thread; the official `thread/fork` does this and accepts `lastTurnId`.
- **Fork the thread at its latest turn**: the parent may have advanced after the DSH fork, so the branch would inherit history it never showed; the turn id is derived from the projected item instead.
- **Hand off when fork fails**: still safe and still available; only the exact clean case takes the native path.

## Consequences

A clean Codex fork no longer summarizes its inherited history; the first branch turn resumes a new Codex thread already containing the copied turns. Extra native thread records stay in Codex storage until deleted (not auto-removed on DSH branch deletion). An open-cut or failed fork still costs a handoff.

## Verification

`tests/codex-fork.spec.ts` covers seed detection, rollout item→turn mapping, ambiguous candidates and the app-server `thread/fork` request. `tests/codex-fork-runtime.spec.ts` joins a real DSH rc.4 `SessionData` fork, the Together pre-step and a fake Codex provider to prove the native fork is requested at the exact cut with no handoff tool call, and that a refused fork still hands off. The real failing session's fork log and parent rollout were also replayed offline: seed item `msg_0d21df74…` mapped to the parent's last turn `01a2a335…`.
