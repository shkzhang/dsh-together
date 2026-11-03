# Agent Note: the notes panel's project scope resolves the workspace from the live Session

Status: implemented

English | [中文](2026-11-03-federated-notes-project-scope-resolution.zh.md)

## Cause

The sidebar notes panel showed session notes and kept the project tab empty. Session notes path off the Session id alone, so that scope always worked; the project scope needs the workspace the Session belongs to, and the route only knew two file hints: the handoff envelope and the shared `active-session.json`. Both are written by federated turns, so a conversation served by DSH itself never produced one — `active-session.json` on the affected machine held `{ sessionId, handoffDir }` for an unrelated session and no `cwd` at all. A directory scan for the newest project notes file was the last resort, but the running host process had booted before that code was built (the app started 19:05; the fallback landed 19:29 and the last build 19:43), so the deployed-but-not-loaded fix could not answer either. A stale DSH host keeps serving the bundles and route handlers it booted with; only a restart composes them again.

## Decision

The live Session store is the authority: `ctx.get('sessions')` returns the Session whose header carries the absolute workspace `cwd`, for native and federated conversations alike. The route reads that first, persists it as `sessions/<session id>/workspace.json` so a later open of the same Session resolves without a live store, and only then falls back to the handoff envelope, the shared `active-session.json` — trusted only when it names this very Session — and finally the projects directory, decoded back into a workspace path. The answer reports the resolved `cwd` and its `source`, a project write is refused with 409 when no workspace resolves instead of landing in `projects//notes.md`, and the panel reloads the scope it switches to and shows the server's hint when a scope is empty. One module, `notes-paths.ts`, now names the federated root and both notes files, and the plugin passes the configured root through the native tools, the route, and the handoff injection, so every channel reads and writes the same file.

## Verification

`tests/notes-routes.spec.ts` covers the live-session resolution plus the persisted record, the record fallback, an `active-session.json` that names another Session (never followed), the 409 on an unresolved project write, an explicit `cwd`, session notes staying keyed by id, and the missing-session-id rejection. The plugin suite passes except two pre-existing sandbox failures (both specs write into the real `~/.codex` and `~/.dsh`, which this file sandbox denies; both fail identically on the clean baseline).
