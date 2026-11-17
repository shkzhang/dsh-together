---
kind: bug-fix
date: 2026-11-09
status: implemented
---

# Shared DSH tools execute as a one-call batch

## Problem

Every shared tool that ran through the DSH tool registry failed on both external
harnesses while the plugin's own bridges worked. A Claude Code session and a
ZCode session in the same profile both reported:

```
Error: DSH tool failed: Tool batch execution failed <- Cannot read properties of undefined (reading 'map')
```

The affected set was exactly the tools dispatched through the registry:
`dsh_job_run` (→ `bash`), `dsh_tool_render_ui`, `dsh_tool_validate_dsh_ui`,
`dsh_tool_read_page`, and `dsh_goal_update`. `dsh_notes_read`,
`dsh_notes_append`, `dsh_context_read`, `dsh_skill_read`, and `dsh_open_file`
kept working because each has its own implementation in the runtime and never
enters the registry.

## Cause

`executeDshTool()` called the service with one call's fields:

```ts
tools.execute({ callId, name, arguments, agent, signal })
```

The service settles a whole BATCH. Its `execute(input)` reads `input.calls` and
maps over it, so an input without `calls` failed before any tool body ran:
`calls` was `undefined`, `undefined.map` threw, and the resulting
`ToolBatchExecutionError` carried only the wrapper message. The `cause` — the
actual `TypeError` — never reached the harness until the previous change started
reporting it, which is what made this diagnosable.

The registered tool set was therefore never the problem: the call into the
registry had the wrong input.

## Decision

A shared call is a one-element batch:

- the request is `{ calls: [{ id, name, arguments }], agent, signal }`;
- the settled batch's `results[]` is read by `callId`, so a batch answered out of
  order still yields the right result;
- a batch without a result for the call reports that instead of inventing one.

## Consequence

`dsh_job_run` and the bridged `dsh_tool_*` entries execute on both Claude Code
and ZCode. The failure text no longer appears for them; if a call is refused by
policy, the reason now survives to the harness instead of a wrapper message.
