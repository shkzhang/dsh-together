---
kind: bug-fix
date: 2026-11-09
status: implemented
---

# A refused shared tool reports why it was refused

## Problem

Under the `auto-approve` preset, shared DSH tools came back to the external
harness as `Error: DSH tool failed: Tool batch execution failed`, and one call
as `DSH tool failed: unknown error`. The user could see that tools failed and
nothing about the cause; earlier calls to the notes/context/skill bridges in the
same turn had succeeded.

## Cause

Two independent reporting losses, both in the hand-off between the federated
MCP server and the host runtime.

1. **The runtime wrote `text`, the server read `error`.** `executeSharedToolRequest`
   has two failure shapes: the generic registry path writes `{ ok: outcome.ok,
   text: outcome.text }`, and the dedicated paths write `{ ok: false, text }`
   too, while only the `catch` block writes `{ ok: false, error }`. The MCP
   server read `response.error ?? "unknown error"`, so every refusal that
   arrived as `text` — including the auto-review gate's own
   `Auto review rejected tool "…"; its body was not executed` — was replaced by
   `unknown error`.
2. **The runtime flattened the wrapper and dropped the cause.** The registry
   wraps a drained batch in `ToolBatchExecutionError`, whose message names only
   the wrapper; the tool's real failure rides on `cause`. The catch block
   reported `error.message` alone, so the one string the user saw said "Tool
   batch execution failed" and named nothing.

The two losses are independent, and together they made the underlying event
unreadable: the wrapper message survived while its reason did not, and a refusal
carried in `text` became the placeholder. What the underlying event was is not
established here — the point of the fix is that the next occurrence reports it.

## Decision

- `mcp-server/federated-mcp.mjs` reads `error` first, then `text`, then the
  placeholder, so a refusal keeps whichever field the host used.
- `describeFailure()` walks the `cause` chain (bounded to five links, distinct
  messages only) and the response carries the whole chain, so a wrapper no
  longer erases its reason.

## Consequence

A refusal carried in `text` now reaches the harness with its own words instead
of `unknown error`, and a wrapped failure carries its `cause` chain, so a
`Tool batch execution failed` is followed by the reason the batch failed. The
reporting fix does not change whether a call runs; it makes a failure
diagnosable instead of looking like an internal crash.

`dshToolCatalog()` also read the registry with no scope while execution
dispatches with the turn's own agent. A tool registered only on the agent's
layer could therefore be offered to the model and then resolve as unknown. The
manifest is now built with the same agent scope execution uses.
