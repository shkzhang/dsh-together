# Agent Note: Federated Harness runtime

Status: implemented

English | [中文](2026-09-10-federated-harness-runtime.zh.md)

## Problem

Users move between DSH, Codex, and Claude Code because each product performs best with its native Harness, settings, tools, and account capabilities. Sending every model through one third-party API endpoint loses product-specific behavior, while independent product transcripts prevent DSH Web and mobile clients from showing one shared conversation or answering native approval and question requests.

The integration needs one durable DSH timeline without replacing native product sessions. It must also keep released DSH Session JSONL valid, avoid a second implementation of Skills or MCP configuration, preserve managed process ownership, and prevent the DSH model from executing an external-routed request twice.

## Decision

The plugin uses a federated Session. The root DSH Session owns the shared transcript and client synchronization. Codex owns one resumable native thread, Claude Code owns one resumable native session, and the workspace plus Git state owns file truth. Workspace sidecars connect these authorities: `dsh.handoff.v1.json` carries bounded DSH history and the complete current input, while `state.v1.json` carries the selected Harness, mode, cursors, and native bindings.

The `/harness` command selects `dsh`, `codex`, or `claude` and `default` or `plan` for the next turn. The router joins `agent/pre-step` before downstream listeners. A return to DSH bounds oversized external history through the [native handoff checkpoint](../bug-fix/2026-11-13-federated-native-handoff.md), then delegates input admission. An accepted external route writes the handoff, runs one native turn, projects the product stream into standard DSH `step/*`, `user/message`, `assistant/message`, `tool/call`, and `tool/result` events, saves the returned native binding, and returns a reject decision. The agent loop still owns `turn/*`, and rejection prevents a duplicate DSH model request.

Codex uses the pinned `@openai/codex` app-server protocol and persistent `thread/start` or `thread/resume`. Claude Code uses the official Agent SDK with persistent sessions and routes every SDK-spawned process through `ctx.subprocess`. Both providers preserve native configuration and authentication. Their approval and structured-input callbacks use DSH approval and question services when available.

The projector assigns provider-qualified tool ids, pairs each result with its exact call sequence, embeds complete assistant stream records, and rejects a successful native turn without visible assistant text. A Step publishes exactly one assistant message, so narration a product reports as its own item merges with the tool calls that follow it in that Step and content arriving after that message opens the next Step; DSH's chat surface keeps only the last message of a Step, which is why a second message there hides the first. A provider failure writes error results for unfinished tools and closes the synthetic step before the failure propagates. Sidecar writes are serialized per Session, atomically renamed, and owner-only on POSIX systems.

The existing one-shot Codex and Claude Code subagent providers remain separate. They execute isolated delegated tasks and return a final child result; this plugin routes the root Session, persists native product context, and projects intermediate assistant and tool events into the shared timeline.

## Alternatives considered

**Route every model through DSH's LLM adapters.** This keeps one request protocol but discards native Harness sessions, product tools, approvals, settings, and product-only capabilities. The plugin drives each official Harness instead.

**Import native transcripts as the only source of truth.** Native logs differ in lifecycle and durability semantics, and importing after completion cannot serve live approvals or clients. The plugin writes standard DSH events during a DSH-originated native turn while keeping the native log as product context.

**Copy Skills, MCP, and product settings into a common schema.** Copies would drift and would make the plugin another configuration authority. Each Harness reads its native configuration, while the shared workspace supplies common files where the products already support them.

**Replace DSH Session events with a plugin-specific transcript.** Existing clients would require a second renderer and later DSH turns could not derive model history through the normal Session surface. The projector uses core event types and generic tool cards.

**Attach directly to Codex Desktop in the first provider.** Desktop owns capabilities that the managed CLI app-server cannot expose, including computer use. The provider interface reserves `attached-native-host`, but the shipped Codex provider remains process-owned and reports that capability as unavailable.

## Verification

Unit tests cover sidecar validation and concurrent updates, handoff construction, assistant streams, tool pairing and failure cleanup, Codex item and app-server mapping, Claude SDK message mapping, external-turn routing, provider disposal, command behavior, and real Loader configuration rejection. The package typecheck, test, and build commands run without a product account or real model API.

## Consequences

DSH clients receive one durable conversation with external assistant and tool activity, while Codex and Claude Code retain the contexts and capabilities that depend on their native Harnesses. Switching back to DSH retains short projected histories and replaces oversized histories with the configured handoff checkpoint; original events remain in the log. Switching back to a product resumes its native binding.

The first version synchronizes only turns initiated from DSH. It does not tail independent native-client turns, publish token-level live chunks, admit generated image paths as durable DSH attachments, repair gaps from native transcript files, or attach to Codex Desktop. Native tool side effects are not rolled back after cancellation or failure. These omissions preserve one clear owner for each current behavior and leave compatible extension points for transcript synchronizers, client renderers, attachments, and attached native hosts.
