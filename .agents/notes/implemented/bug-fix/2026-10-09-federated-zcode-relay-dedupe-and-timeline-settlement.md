# Agent Note: ZCode subagent relay reports one call, and the persisted timeline settles what the wire drops

Status: implemented

English | [中文](2026-10-09-federated-zcode-relay-dedupe-and-timeline-settlement.zh.md)

## Cause

The app server relays a subagent's inner tool call into the parent session's event stream twice: once as `tool_subagent_agent_<agent>_call_<hex>` with the full lifecycle, and again as the bare `call_<hex>` with a start and no result ever following (verified against the product's own `db.sqlite` — the bare ids exist only on the wire, never in the parent session's persisted parts). The live turn deduped on the exact id string, so the bare re-report opened a second call. The projector withholds every later fact behind an open call to keep call and result adjacent, and releases a call only after 120 s on the next arriving event, so one unresolved call froze the transcript in two-minute bursts; a 43-minute research turn with four parallel subagents accumulated 146 such calls, and `finish()` refused the turn as `provider completed with unfinished native tools`. The relay also drops results outright for calls that outlive its event flow — the four parent Agent calls sat `completed` with full reports in the product's database while the wire never delivered their results, so they were stall-released as errors and their reports never reached the transcript.

## Decision

The adapter matches calls on their native id tail (`zcodeNativeCallKey`), not on the wire string: the first id published for a call wins, later reports of the same call are dropped, and a result arriving under either shape settles the call the turn actually opened. At a live turn's settlement, `project()` reconciles the calls still open from the state the persisted timeline holds (`zcodeTimelineToolStates`): a call the timeline proves terminal lands as its own `tool-completed` with the product's output, a call still in flight there stays with the turn's own settle semantics, and a call with no timeline row is left to the projector's stalled-release and failure paths. The projector is untouched — settling an already-settled call is already a no-op there, which is what makes the reconciliation safe next to a stall release.

## Validation

Unit tests cover the id-tail mapping and the timeline state index; scripted app-server turns cover both relay orders (one started/completed pair either way, the re-report gone), and a dropped Agent-style result settling at turn end from a real SQLite fixture while an in-flight call stays open. Typecheck, the full plugin suite, and the build pass.
