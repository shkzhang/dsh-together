# Agent Note: Federated Harness drives ZCode turns from live events

Status: implemented

English | [中文](2026-09-18-federated-harness-zcode-live-events.zh.md)

## Problem

The app-server migration left the ZCode adapter projecting a turn from two sources: live `model.streaming` text deltas plus permission-triggered tool rows during the run, then the whole persisted SQLite timeline at `turn.completed`. Three symptoms followed, reproduced in a recorded session (`--Users-skzhang-dsh-workspace--/session-224626c6…`):

1. **The transcript stalled after the first tool call, then flushed at turn end.** The log held one live `tool/call` (published by the permission bridge), then 60+ events sharing one millisecond timestamp once the turn settled — every later step, tool card, and result at once. Tool activity outside permission asks had no live source at all.
2. **Every side effect asked, twice.** A workspace-write Session mapped to the product's `build` mode, where each mutating tool asks; the DSH approval chain answered in 0.6–1.6 s (the auto-approve reviewer runs a model call), the app server re-sent each ask after exactly one second, and 27 asks in one turn cost ~30 s of pure round-trips.
3. **Tool cards rendered as unknown tools.** ZCode's native names (`Bash`, `Write`, `Edit`, `glob`) passed through, while the Codex adapter re-names its calls onto DSH's own `bash`/`write`/`edit` cards — the presentation the client actually keys on.

## Proposal

Drive every turn from the `session/event` notifications the product itself renders from, and stop replaying the timeline when they arrive. The event vocabulary comes from the app bundle's own zod schemas (`zcodeSessionEventSchema` and its payload unions), validated against a live probe: `model.streaming` carries `text_delta`, `reasoning_delta`, and `tool_call` (with the complete parsed input), `tool.updated` carries `scheduled`/`started`/`progress`/`result`/`error` (result holds the display output, wall-clock duration, and command exit code), and `turn.failed` joins `turn.completed` as a settlement.

- **Live projection.** `ZcodeLiveTurn` folds the stream per turn: text and reasoning deltas publish transient `assistant-delta` chunks (reasoning streams as live text exactly the way Codex summaries do); a model message settles as an `assistant` event when its tools schedule, when the next message starts, or at settlement; `tool_call` and `tool.updated scheduled` publish `tool-started` (deduplicated by call id — both sources report each call, the stream first with full input); `tool.updated result/error` publishes `tool-completed` with the product's own output plus `durationMs`/`exitCode` metadata. The turn's aggregate usage rides the final assistant event.
- **Settlement.** `turn.completed` settles the trailing message and resolves the turn; a non-`success` `resultType` raises (`error_*`) or reports `interrupted` (`cancelled`); `turn.failed` publishes the partial narrator text and rejects with the product's own error — previously a failed turn hung until abort, because only `turn.completed` settled.
- **Timeline replay becomes the fallback.** When no live fact arrived (a subscription race, an older core), the settled projection replays the SQLite timeline exactly as before. When live events arrived, the timeline is still read once — only to advance the binding cursor, so a later fallback turn never re-emits what the transcript already holds.
- **Workspace-write runs in `edit` mode.** Probing showed `edit` runs Write/Edit/Bash/Read with no asks at all — including workspace-outside writes — while a network command (`curl`) still asks; `build` asks for every side effect. `zcodePermissionModeFor` therefore maps workspace-write to `edit` regardless of the approval policy (the DSH knob already permits workspace writes; the asks that remain bridge to the DSH approval chain), keeps `build` for read-only Sessions so a write is a DSH decision, and `yolo` for explicit full access.
- **Re-asks fold into the pending decision.** The client keys in-flight permission promises by call id: the app server's one-second re-ask returns the decision already on its way instead of walking the approval chain a second time. E2E with a deliberately 1.5 s-slow approval: one `approve()` call, one allow, both server requests answered.
- **Tool presentation maps onto the DSH cards.** `zcodeToolDisplay` re-names `Bash`→`bash` (`command`/`description`/`workdir`), `Read`→`read`, `Write`→`write`, `Edit`→`edit` (the diff card derives its hunks from `file_path`/`old_string`/`new_string`), `Glob`/`Grep`→ the search rows, `WebFetch`→`web_fetch`, `WebSearch`→`web_search` (`query` becomes `queries`), `TodoWrite`→`todo_write`; unknown and MCP tools pass through under their own names. The live path, the permission bridge, and the timeline fallback all present through it.

## Decision detail

- **The stream's own text is authoritative when it delivered.** At settlement, a trailing streamed message publishes as the final assistant event even though `turn.completed` also carries an assembled `response` — they are the same text, and re-emitting the response would duplicate the message. The response publishes only when nothing streamed, which also marks the turn as live-worked so the timeline replay stays off.
- **Reasoning precedes text in settled content**, matching the timeline projection's part order; live, both stream as text chunks because that is how the DSH live frame surface renders reasoning today.
- **No persistent permission updates.** The protocol's `permissionUpdates` (`addRules` with `behavior: "allow"`) would stop repeat asks by writing project-scoped rules into the user's own ZCode permission store — a DSH decision leaking into product state that outlives the Session. `edit` mode plus re-ask folding removes the ask volume without that leak.
- **`tool.updated progress` is ignored.** Its stdout/stderr tails would need a live-output surface DSH tool cards do not expose; the settled result carries the complete output.

## Alternatives considered

**Keeping the timeline replay and fixing only its timing.** The replay is structurally settle-time: SQLite rows commit as parts close, and re-reading per event would race the writer for no gain the notifications do not already carry.

**Answering asks faster instead of folding re-asks.** The approval chain's latency is the reviewer's model call — not the adapter's to bound. Folding makes correctness independent of that latency.

**`permissionUpdates` for session-scoped always-allow.** Fastest ask elimination, rejected for the persistence leak above; the product's `allow_project` option writes the same store.

## Risks

- **The notification vocabulary is bundle-derived.** Unknown `session/event` types are skipped, so a newer app costs nothing; a renamed `tool.updated` or `model.streaming` payload degrades to the timeline fallback rather than failing the turn. Bundle schemas were re-read for CLI 0.16.5 (desktop 3.12.3) and every shape was validated by a live probe and a scripted e2e against the real app-server with the Sub2API provider's `deepseek-v4.1-flash`.
- **`edit` mode is wider than the DSH sandbox in one dimension.** The product draws no workspace boundary for file writes in `edit` mode (verified: a home-directory write asked nothing), while DSH's own workspace-write sandbox blocks outside-workspace paths. The DSH knob governs asks, not the product's filesystem ceiling; a future product mode that scopes writes would close the gap.
