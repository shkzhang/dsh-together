# Agent Note: notes reads page by bytes and handoffs carry the workspace's project notes

Status: implemented

English | [中文](2026-11-03-federated-notes-paging-and-injection.zh.md)

## Cause

A notes file is capped at 64 KiB, and `dsh_notes_read` returned the whole file every call. A harness that wanted one decision paid for the entire history, and the model had to read the workspace's project notes before it could use them — a read it usually skipped, so the durable facts one workspace's conversations share stayed invisible on handoffs.

## Decision

`dsh_notes_read` gained `query`, `offset`, and `limit`, implemented identically in the federated MCP server and the DSH-native tools: whole `## ` entries are filtered by a case-insensitive substring over heading and body, then one byte window (`offset` forward, `limit` clamped to 256–16384 bytes) is cut with both ends shrunk to UTF-8 code-point boundaries, so a page never splits a character. The metadata head reports `bytes`, the effective `offset`, `returned`, `hasMore`, `cap`, `updatedAt`, `scope`, and — when filtering — `query` and `matched`; a page that is not last names the next offset, a past-end read says so, and a query with no match is an ordinary answer rather than an error.

Every handoff envelope also carries `projectNotes`: the workspace's project notes cut to a 4 KiB UTF-8-safe excerpt with `bytes`, `truncated`, `updatedAt`, and the absolute `path`. The runtime reads it before preparing the envelope, keys the handoff memo on the file's modification time so an edited notes file always yields a fresh envelope, and the envelope-cap trimming halves the excerpt like the other carriers. The handoff prompt names the excerpt and its path; `notesMechanismPrompt` tells a carrying harness that handoffs already inject the project level, that the full file is one `dsh_notes_read({scope:"project"})` away, and that session notes still need appending. The excerpt never replaces a read of the whole file, so nothing depends on the 4 KiB boundary being enough.

## Verification

The MCP server and native tool specs cover query hits and misses, page-by-page reassembly, past-end offsets, and Chinese text paged at 256 bytes without a replacement character; the notes-route spec covers the panel's project resolution. `tests/handoff-v2.spec.ts` covers a missing project notes file, a multi-byte file over 4096 bytes (truncated, byte-capped, no replacement character, full-file `bytes`), the prompt naming the path, and an envelope over its cap still serializable after the excerpt is trimmed. tsc, the plugin suite, and the build pass.
