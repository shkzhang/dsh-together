# Agent Note: Federated system heads belong inside an opened step

Status: implemented

English | [中文](2026-09-30-federated-session-head-order.zh.md)

## Cause

The external-turn runtime seeded a protected `system/message` before calling `projector.begin()`. That method wrote `step/start` afterward. Native V4 restoration requires a system message to match an open turn and step, so an apparently successful live conversation failed after restart. The prior head-only test omitted turn markers and checked only surface ordering; it could not detect the invalid lifecycle.

## Decision

`DshTurnProjector.begin()` owns both step opening and optional head insertion. It writes the head after opening the step and before user messages, using the projector's actual turn and step. Only an empty transcript accepts this head. Removing the head would reintroduce failure when a later native DSH turn appends a system prompt, while adding one to an existing unprotected transcript is itself invalid.

## Validation and recovery

The runtime regression includes complete turn lifecycles and current-format restoration. `scripts/check-session-replay.mjs` resolves DSH dependencies from an explicitly supplied installed runtime, tests the built plugin with fake Codex, Claude, and ZCode providers, and reloads JSONL in independent processes. It covers repeated external turns, a later native system prompt, failures, cancellations, an incomplete prefix, and a noninitial step. An inverted head/step pair must be rejected. Official 0.2.0-rc.2 passed 18 cold reopens and rejected all three deliberately inverted histories; no model API is called.

Repairing existing corruption is separate from plugin startup. An affected history requires an exact-byte backup, the Session's exclusive write lease, unchanged-input hashes, analysis of references to changed sequence positions, and successful official restoration of the staged replacement before atomic publication. The plugin never silently rewrites history or relaxes the official validator. Installed plugin changes take effect when the Host next starts.
