# Agent Note: the notes panel names its workspace; the host stops guessing

Status: implemented

English | [中文](2026-11-03-federated-notes-client-named-workspace.zh.md)

## Why

The previous fix (`2026-11-03-federated-notes-project-scope-resolution`) moved workspace resolution into the host's session store but left two guesses, and every project still showed the same project notes:

1. **The fallback scanned across projects.** `ctx.get('sessions')` only answers for a Session the host store has entered. When the panel's session was not among them, the route fell back to the handoff envelope, then to the shared `active-session.json`, and finally scanned `projects/` for the newest `notes.md`. That scan always returns one workspace (here `deepseek-harness`), so every project displayed its notes.
2. **The client knew the workspace and never said so.** The panel's keyed tab receives a `sessionId`, and the client's `sessions.list.getSnapshot().byId[sessionId].cwd` is that session's absolute workspace; the panel sent no `cwd`, leaving the host to infer.

The reproducing host was also still running the pre-fix build: `curl '/api/federated-harness/notes?sessionId=probe&scope=project'` returned the harness notes with no `cwd`/`source` in the response, which only the older handler omits.

## Decision

The side that knows the workspace states it:

- New `src/client/sessionCwd.ts`: `apply()` binds the client `sessions` service and `sessionCwdOf(sessionId)` reads the current snapshot; the panel sends `cwd` on both GET and PUT.
- The route prefers the client `cwd` (it must be absolute), persists it as `sessions/<session id>/workspace.json` before answering, and reports `source: 'client-cwd'`. That record keeps later reads and the `dsh_notes_*` tools in the same workspace without a live session.
- The `projects/` directory scan is **removed**: an unresolved workspace answers empty content plus a hint, and a write answers 409, instead of borrowing another project's notes. Live-session resolution stays as the fallback for callers that send no `cwd`.
- The panel's poll reloads the project scope when the session list learns the `cwd` after the first render, so a not-yet-ready snapshot does not leave it empty.

## Verification

`tests/notes-routes.spec.ts`: the client `cwd` takes effect and records the workspace, the directory scan no longer crosses projects (unknown workspace answers empty with a hint), explicit `cwd`, record and live-session fallbacks, the 409 refusal, and session notes keyed by id — 9 passing. `tsc --noEmit` clean; `scripts/build.mjs` emits `lib/index.js` (contains `client-cwd`) and `lib/client.js` (contains `bindSessionCwd`), neither containing `notes-scan`. The full plugin suite passes except the pre-existing sandbox EPERM in `tests/zcode.spec.ts` (writes the real `~/.dsh`).
