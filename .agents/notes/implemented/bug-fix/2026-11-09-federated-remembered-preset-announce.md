# Agent Note: apply the remembered permission preset after the creation announcement

Status: implemented

English | [中文](2026-11-09-federated-remembered-preset-announce.md)

## Cause

Every new Session started on the deployment default (`workspace-write`, shown as 工作区编辑) instead of the preset the user picked last. The Session log shows the shape: a preset event at creation and a manual `/permission auto-approve` command a few seconds later, never a restored one. Sessions from 2026-11-05 and the morning of 2026-11-06 log `auto-approve` as their only preset event, so the restore used to work; from 2026-11-06 14:28 onward it never ran again.

The plugin applied the preset from its `session/created` listener, and the DSH 0.2 session store refuses appends while that announcement is still dispatching — the window exists so a throwing listener rolls the creation back:

```js
if (entry !== void 0 && entry.announcement !== "complete")
  throw new Error(`session "${this.id}" cannot append before session/created completes`)
```

`permissionPresets.set()` writes `permission/preset` (plus the sandbox and approval events), so the write threw inside the listener. The plugin's own `try/catch` contained it and reported it as "remembered permission preset … no longer exists", which is why the failure looked like a missing preset setting rather than a refused append.

## Decision

The listener now defers one microtask before applying. The store dispatches `session/created` synchronously and sets `announcement = "complete"` before returning, so the deferred write runs against an announced Session and the composer still shows the remembered preset before the first message. The catch is split in two: an unresolvable preset keeps the "no longer exists" diagnostic, while a refused write reports that the preset could not be applied.

`tests/runtime-fixes.spec.ts` models the store guard: its fake `permissionPresets.set()` throws until the creation dispatch returns, and the test fails with `expected [] to deeply equal ['auto-approve']` when the deferral is removed.

## Verification

- The regression test fails without the deferral and passes with it.
- Typecheck, the full vitest suite and `node scripts/build.mjs` pass at HEAD plus this change; the only failures in an isolated worktree are the two `codex-reconnect` cases that need to write `~/.codex/config.toml`, which the sandbox denies there.
- Deployed to `~/.dsh/local-plugins/federated-harness` (`lib` and `src/runtime.ts`); the running desktop app keeps the bundle it booted with, so the fix takes effect after a restart.
