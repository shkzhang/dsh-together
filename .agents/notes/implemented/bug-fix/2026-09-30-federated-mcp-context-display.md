# Agent Note: Per-turn MCP context and readable Codex results

Status: implemented

English | [中文](2026-09-30-federated-mcp-context-display.zh.md)

## Cause

The runtime exposes `dsh_context_read` on ordinary external turns, but only handoff preparation wrote its required `transcript.md`. A conversation that began and remained with Codex therefore exposed a tool whose backing file did not exist. Separately, the Codex adapter serialized an MCP content envelope as indented JSON. A failed tool card used the first output line as its error summary, displaying only `{`; approval success did not imply tool execution success.

## Decision

Before calling an external provider, the runtime exports the accepted conversation to `context-transcript.md` when context reading is enabled. The existing configured transcript tail cap bounds it. Atomic replacement prevents readers from observing a partial rewrite. A separate file keeps the earlier handoff transcript and its recorded hash consistent. The MCP server prefers the current snapshot and retains the original handoff file as the read source for older installations; its page metadata identifies the selected file. This is a snapshot at provider-turn start, not a live tail of the running turn.

The Codex adapter unwraps MCP text and protocol-error messages, retains nontext and structured data, and stores the native result/error in persisted metadata. A native `isError` flag remains a failure. Plugin-owned historical MCP cards decode existing envelopes for display; session events remain unchanged. The code neither hides real failures nor treats a missing export as empty successful context.

## Verification

Focused mapping, historical text, runtime, MCP subprocess, and handoff tests cover readable errors, successful output, preserved data, context availability before the first handoff, refreshed continuation input, and unchanged handoff transcripts. The installed-runtime replay smoke also invokes the real built MCP server from fake provider turns, without model calls. Plugin changes take effect after a complete Host restart.
