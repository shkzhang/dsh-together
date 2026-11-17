# Agent Note: mirror native Claude tasks into the DSH job roster

Status: implemented

English | [中文](2026-11-11-federated-claude-task-jobs.zh.md)

## Problem

Claude Code runs background work of its own — `Bash` and `Monitor` tasks the CLI keeps on its side of the connection, reported as `task_started`, `task_updated`, `task_notification`, and `background_tasks_changed`. In `session-41cac269…` one conversation accumulated 23 of them. DSH's session-header job list showed none: it renders `ctx.jobs` rosters, and only DSH's own producers register there, so the same session displayed two unrelated notions of background work.

## Decision

Each reported task run becomes one job of kind `claude`, owned by the DSH session, labelled with the CLI's own description. The mirror is keyed by task id plus run id, because a resumed native task keeps its id and earns a new run; a listed run is never listed twice. Settlement comes from `task_notification`'s status, or from a terminal `task_updated` patch when the notification never arrives, and maps `completed`/`failed`/`stopped` onto the registry's outcomes. Ending the connection settles whatever is still running as `killed`.

Killing the job asks the CLI to stop that task through `Query.stopTask`, so the list's stop button acts on the work instead of only hiding the row. Registration is best-effort by design: a composition with no job controller, or a registry that refuses the owner, leaves the transcript notices intact and lists nothing.

## Alternatives considered

**List native tasks in a panel of the plugin's own.** That announces a second background-work surface beside the one DSH already owns, and loses the per-session roster, the live output panel, and the kill control for free.

**Register one job per connection instead of per task.** The roster would show a single row whose label could not name which task is running, and a kill could not target one task.

**Treat every task frame as a chance to re-register.** A resumed task and a repeated frame look alike in the task id alone, so re-registering would duplicate rows.

## Consequences

The roster mixes DSH-owned jobs with mirrored ones, distinguished only by kind. A mirrored job carries the label and status the CLI reported; it does not expose the task's output through the job's own output ring, which stays with the transcript notices. Task frames arriving before the first DSH turn is attached still list, because the mirror reads the connection's notices directly rather than the projection.

## Verification

`tests/claude-task-jobs.spec.ts` covers registration with the CLI's label, settlement from a notification and from a terminal patch, the human kill reaching `stopTask`, connection teardown settling what is left, and the no-registry path. The runtime, lifecycle, projection, and protocol suites pass with it, together with typecheck and the built entry.
