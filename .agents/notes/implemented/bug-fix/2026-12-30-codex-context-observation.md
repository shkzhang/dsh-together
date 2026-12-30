# Read-only Codex context observations

Together beta.8 (`5b405f2`) can observe the most recent Codex request input and native compaction completion. `/hcompact status` retains the pending compaction plan and adds the observation; the existing mode picker shows these states in English and Chinese only for Codex. Other engines retain their existing menu text. Commands, default `auto`, billing and history management retain their existing roles.

## Data contract and ownership

`HarnessEvent` adds an internal `native-context` event. `contextTokens` is exactly the confirmed live turn's `thread/tokenUsage/updated.tokenUsage.last.inputTokens`: a finite, nonnegative safe integer including cache hits once. It is neither accumulated billing usage nor a context estimate. `contextWindow` is optional positive finite `tokenUsage.modelContextWindow`. Missing or malformed reports do not invent samples. This contract applies only to Codex.

The protocol confirms the thread and turn from `turn/start`, buffering up to 256 early observations in notification order. Resume replays and mismatched identities are ignored. Completed `contextCompaction` items require a nonempty ID, a missing or completed status, and no error. Legacy `thread/compacted` is paired with the corresponding modern completion in either order so an intervening new sample survives. Different item IDs in one turn still invalidate samples separately. Manual maintenance shares the item validator but preserves the legacy missing-ID acknowledgement and still requires a matching successfully completed turn.

State is held per Session object and native thread. Ordinary live turn openings preserve valid samples. Harness switches, fresh threads, edits, failed or cancelled turns and maintenance, rewinds, native command paths, reconnects, and desktop-owned turns hide uncertain samples: those paths cannot prove that the latest input observation remains current. A successful manual compaction shows “awaiting a new input sample.” `compactionObserved: true` preserves the independent fact of an observed compaction when a later sample arrives on the same thread. Uncertain ownership clears both. Forks and runtime restarts have no inherited memory sample and show unknown.

A rejected Harness selection preserves the original Codex observation; invalidation occurs only after the selection commits. While `/hcompact auto` is pending, the existing binding check hides the observation. Immediate `/hcompact cancel` can reveal it again only while the original thread is still valid and no rotation or internal summary has begun. Internal handoff summaries clear uncertain Codex state and consume telemetry without sampling it. Their input therefore cannot reappear as the user's latest input if target setup fails and the plan is cancelled. Handoff execution and binding policy are unchanged.

## Read-only display and limits

The existing Models Remote service adds `readNativeContext`. It reads only a live Agent's memory, validates the current Codex binding, and returns state/count/window without thread or Session IDs. It never activates a cold Agent. The picker validates this result and displays unknown when reading fails or the route changes. It does not fall back to historical projection samples. The status command uses the same memory state and binding check. Other projectors ignore the internal event; the runtime consumes it before message projection.

There is no observation persistence, plugin record, session-store dependency, new session event, message storage, or projection change. Projection version 7 is unchanged. No CLI minimum or version lock is introduced.

Shortcut: legacy notifications have no operation ID, so only one legacy completion per turn is accepted; upgrade when Codex provides IDs on that notification. Distinct modern IDs remain observable. Early-buffer overflow hides the sample; the per-turn ID set is capped at 256 and exceeding it produces unknown.

## Verification

Standalone tests use local DSH 0.4.0-rc.1 packages and in-memory JSON-RPC/Session fixtures, with no real CLI, model, profile or conversation. They cover protocol → runtime → command/Remote/menu, billing isolation, early and duplicate notifications, distinct same-turn compactions, failure/ownership invalidation, absence of extra log records, Remote failure and cold-session degradation, both picker languages, default auto and the manual success contract. The built plugin imports with a Node resolution hook rejecting `@deepseek-ai/dsh-session-store`; neither host nor client bundle imports that package. The accepted beta.8 regression baseline contains 54 existing failures caused by older Session/SessionStore fixtures and injection assertions; compare failure names rather than treating those tests as proof of these paths. Real Codex/Desktop notification rates and old-host execution remain unverified.
