# Agent Note: Handoff v2 — bounded three-mode envelope with source-side summarization

Status: implemented

English | [中文](2026-09-22-handoff-v2-modes.zh.md)

## Problem

The v1 handoff copied up to `maxHistoryMessages` DSH messages verbatim into `dsh.handoff.v1.json`, so a handoff's cost grew with conversation length: the file could balloon, and the target spent unbounded time reading it. The v1 flow also had one strategy only — a dead or quota-exhausted previous harness could still block nothing, but nothing carried meaning forward either, and the user asked for three explicit strategies (summary / notes / minimal), a summarization the previous harness performs itself from a short prompt, a federated MCP injection without workspace instruction files, a stable fallback that never depends on the previous harness, and a settings page that shares DSH tools with the external harnesses.

## Decision

`dsh.handoff.v2.json` replaces the history array with three bounded carriers: a `brief` (an authored summary or a deterministic digest), `notes` (the capped cross-harness notes file), and a pointer to a tail-capped `transcript.md` export with a content hash. Fixed file names keep the handoff directory constant-size. Four strategies pick the carrier — `summary` runs one summarization turn on the previous harness's own bound session with a short English prompt (Codex-compact style, no context copy), `notes` carries the shared notes file, `minimal` carries the pointer only, `auto` walks fresh-notes → summary. The summarization turn projects as a single synthetic `federated_handoff` tool card (prompt in arguments, summary in result, deltas streamed as argument fragments) sharing the turn's frame-revision counter and offsetting the target projector's step numbers.

Every strategy shares one floor: when the carrier fails (dead harness, quota, `summaryTurnTimeoutMs`), the envelope falls back to a deterministic digest built from DSH's own log, records `fellBackFrom` plus a reason, and the target turn proceeds — boundary verified live by timing the summarizer out at 1.5 s and watching Claude answer correctly from the digest.

Injection rides three product seams verified against the installed versions: Codex `developerInstructions` on `thread/start`/`thread/resume` (0.153.4 accepts it; unknown params are silently ignored, so the probe had to check semantics, not acceptance), Claude Code SDK `systemPrompt: { preset: 'claude_code', append }`, and ZCode `session/create` `mcpServers` with `isolation: 'session'` plus native `importedHistory` (claudeCode-format messages) because ZCode has no system-prompt seam — its rules ride the imported first message. The federated MCP server (`lib/federated-mcp.js`, zero-dependency stdio JSON-RPC like dsh-remote-ssh) exposes `dsh_context_read` (paged transcript), `dsh_notes_read`/`dsh_notes_write` (64 KiB cap, rewrite-not-append), and the shared `dsh_open_file`, which posts to a web route the Session's client polls and turns into `sidebarRight.openResource`. A managed skill (`dsh-federated-handoff`) materializes into each harness's skills directory under a managed-marker policy; foreign files are never overwritten and nothing is written into the workspace.

The mode lives in the settings document (`handoff.mode`), so the settings page switches it live; the Profile `handoff` block is the deployment default and the ceiling for every numeric limit. The handoff tools' switches in the sharing card are locked on — they follow the mode by design, because injection correctness (the prompt names `dsh_context_read`) is coupled to it.

## Verification

240 unit tests including new suites for the envelope bounds, the summarize card folding, the MCP server (spawned for real), the skill marker policy, and the request ring. Live run in an isolated home tree (`/private/tmp/dsh-handoff-20260922`, copied credentials, working-tree plugin linked into a minimal profile) with DSH on Qwen3.8-Flash-Next, Codex on gpt-5.6-luna, Claude Code on deepseek-v4.1-flash, ZCode on GLM-5.3-Flash: H0→Codex (digest envelope, file-read answer), Codex→Claude (authored summary in the card and envelope, correct recall), Claude→ZCode (fresh notes carried, MCP reads, correct recall, ZCode itself updated the notes), ZCode→Codex (minimal pointer, transcript recall), timed-out summary (error card + digest fallback + unaffected target), and `dsh_open_file` (file opened in the right sidebar).

Two live-run fixes came out of this: a duplicate `tool-completed` for an already-settled call no longer fails the turn (the approval bridge and the product stream both report an approved MCP call), and the client resolves `sidebarRight` at call time — listing it in the slot scope's `inject` silently killed the whole layers entry on builds where that service resolves late.
