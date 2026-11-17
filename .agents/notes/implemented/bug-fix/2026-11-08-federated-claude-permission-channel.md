# Agent Note: keep the Claude control channel alive — pin the Agent SDK that waits for the run end

Status: implemented

English | [中文](2026-11-08-federated-claude-permission-channel.zh.md)

## Problem

A Claude-routed Session stopped asking for approval mid-turn: every gated tool call returned `Error: Tool permission request failed: AbortError: Stream closed`, and the plugin's own reviewer never ran. In `session-e9262bcc…` 39 calls failed that way between steps 13 and 93 of the second turn; those call ids have no `approval/asked` row in the Session log and no entry in `~/.dsh/federated-harness/auto-approve-audit.jsonl`, while the same Session's first turn has 45 model reviews settled in about a second each. The reviewer and the approval pipeline were healthy; the request never left the product.

The message is the Claude Code CLI's own: `structuredIO.sendRequest` throws `zi("Stream closed")` (an `AbortError`) when its `inputClosed` flag is set, and the permission wrapper turns that into `Tool permission request failed: …`. `inputClosed` means the CLI's stdin — the single control channel that carries `can_use_tool` requests to the host — has already reached EOF, so `canUseTool` is never invoked.

Stdin closes because the Agent SDK ends it once the prompt stream the host owns finishes. `@anthropic-ai/claude-agent-sdk` 0.3.263 ended it at the **first** `result` frame of the process (`firstResultReceived` / `waitForFirstResult` / `transport.endInput`). The CLI keeps running after that frame whenever a continuation run exists — a background shell's task notification, a background subagent, a queued ack — and every permission-gated call in those runs then fails locally and silently. Upstream tracks the class as [anthropics/claude-agent-sdk-typescript#376](https://github.com/anthropics/claude-agent-sdk-typescript/issues/376) and [#384](https://github.com/anthropics/claude-agent-sdk-typescript/issues/384); [#385](https://github.com/anthropics/claude-agent-sdk-typescript/issues/385) is the same channel closing on an ack result.

## Decision

Pin `@anthropic-ai/claude-agent-sdk` at **0.3.319**, which replaces the first-result wait with `waitForRunEnd()`. After the host ends the prompt stream, the SDK waits for the current run's `session_state_changed: idle`, or its bounded ceiling, before ending stdin. This protects that run's outstanding control traffic; it does not keep the channel open for a Monitor notification arriving after idle.

The [connection-lifetime decision](2026-11-11-federated-claude-background-lifetime.md) owns prompt-stream retention, foreground settlement and later background runs. The SDK pin remains necessary compatibility policy, but a foreground approval smoke alone does not establish background-channel safety.

## Alternatives considered

**Keep SDK 0.3.263.** Its first-result shutdown can close stdin before the current run finishes permission requests.

## Consequences

SDK upgrades need lifecycle verification. The host must still own when its prompt stream ends; upgrading the SDK does not replace that ownership.

## SDK-pin verification (2026-11-08)

- `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`, the plugin's vitest suite and `node scripts/build.mjs` passed for the SDK-pin change; the only failures in an isolated worktree were two `codex-reconnect` cases that needed to write `~/.codex/config.toml`, which the sandbox denied there.
- Live smoke test against the installed 0.3.319 CLI and SDK (streaming-input `query()`, `permissionMode: 'default'`, a `Write` that needs a decision): `canUseTool` fired for `Write` and the turn settled `success`.
- Deployed to `~/.dsh/local-plugins/federated-harness` (lib, manifest, lockfile, the two `@anthropic-ai` store entries, and the `@anthropic-ai/claude-agent-sdk` link). The running desktop app keeps the bundle it booted with; the fix takes effect after a restart.
