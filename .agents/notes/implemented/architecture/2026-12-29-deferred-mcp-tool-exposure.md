# Agent Note: Deferred MCP tool exposure and proxy dispatch

Status: implemented

English | [中文](2026-12-29-deferred-mcp-tool-exposure.zh.md)

## Problem

When `dsh-together` shares dozens of DSH plugin and bridged MCP tools over the federated `dsh` MCP server, eager tool-schema injection can overflow Harnesses with a fixed customization token budget. In particular, Antigravity ACP shares a 20,000-token customization budget across Skills, Subagents, and eager MCP schemas: exposing ~90 tools eagerly exceeds the cap and silently drops large tools and user Skills, whereas relying on Antigravity's native lazy `call_mcp_tool` wrapper triggers upstream bugs (post-compaction HTTP 400, stripped nested parameters, and degraded approval prompts).

## Decision

Introduce a Harness-level tool exposure policy in `src/tool-exposure.ts` supporting three modes:

1. **`direct`** (default for Harnesses with native tool search or without eager truncation): `federated-mcp.mjs` advertises all enabled builtin and shared tools on `tools/list`.
2. **`deferred`**: `federated-mcp.mjs` advertises only a compact core set (`dsh_context_read`, `dsh_notes_*`, `dsh_skill_read`, `dsh_open_file`, `dsh_session_query`, `dt_present`) plus `dsh_tool_search`; matching tools are unlocked on demand and announced via `notifications/tools/list_changed`.
3. **`deferred-proxy`** (enabled for `antigravity` now; extensible to any other Harness via a one-line entry in `HARNESS_TOOL_EXPOSURE`): `federated-mcp.mjs` keeps `tools/list` static and compact (core tools + `dsh_tool_search` + `dsh_tool_call`). Models discover hidden tools and their schemas via `dsh_tool_search` (capped at 8,000 bytes per response) and invoke them via `dsh_tool_call`. Once a tool's name and schema are known in the conversation, `dsh_tool_call` can be invoked directly without searching again. On tool error, `dsh_tool_call` appends a bounded `Expected inputSchema` hint for self-healing after context compaction.

To keep UX, permissions, and durable receipts transparent:

- `unwrapFederatedProxyCall` decodes `dsh_tool_call` (including quoted non-identifier keys) into the underlying `mcp__dsh__<wireName>` and inner arguments.
- `acpToolDisplay`, ACP `session/request_permission`, `evaluateWorkspacePermission`, and `SharedToolEventMapper` unwrap proxy calls before display, permission checks, approval prompts, and receipt restoration, so proxied tools render native DSH cards in place.
- Antigravity continues sending `_meta.antigravity.eagerMcpServers: ['dsh', ...]`, now with a ~10-tool core surface (~9.5 KB) well under its 20,000-token budget.
- Instead of hardcoding example plugins in prompts or `dsh_tool_search`, `writeSharedToolsManifest` enriches each published tool entry with its owning plugin/MCP `group`, `plugin` package name, and filtered `package.json` `keywords` (via `resolveToolBundleHints`). Both `toolExposurePrompt` (260-char budget) and `dsh_tool_search`'s description (180-char budget) dynamically summarize only the active deferred categories with a `(+N more)` cap, and `dsh_tool_search` scores matches against `group`, `plugin`, and plugin `keywords` in addition to tool names and descriptions.

## Alternatives considered

- **Keep full eager listing with shortened descriptions**: still scales linearly with user plugins/MCP servers and breaks again as new tools are installed.
- **Rely on Antigravity native lazy loading**: exposes users to upstream `call_mcp_tool` transport bugs and drops automatic tool discovery hints.
- **Use `deferred` (`list_changed`) for Antigravity**: ACP clients that snapshot tool schemas on session creation do not reliably re-inject dynamically added schemas without triggering native lazy fallback; `deferred-proxy` keeps the wire list static while still supporting `deferred` for Harnesses that handle `list_changed` cleanly.

## Consequences

Antigravity sessions keep the full DSH tool ecosystem reachable without blowing the 20,000-token budget or losing Skills, while avoiding native lazy-wrapper failures. Other Harnesses stay on `direct` with zero behavioral change and can adopt `deferred` or `deferred-proxy` by updating `HARNESS_TOOL_EXPOSURE`.

## Verification

- `tests/tool-exposure.spec.ts` covers policy resolution, launch flags, prompt generation, proxy unwrapping, ACP display, in-place receipt restoration, read-only/workspace-write permission evaluation, and bilingual UI metadata.
- `tests/federated-mcp-server.spec.ts` tests end-to-end stdio JSON-RPC behavior for both `deferred-proxy` (compact `tools/list`, search scoring and 8 KB budget cap, `dsh_tool_call` dispatch, `toolSummary` stripping, quoted-key unwrapping, self-healing error schemas) and `deferred` (`notifications/tools/list_changed` unlock).
- `tests/acp-provider.spec.ts` verifies Antigravity unwraps `dsh_tool_call` during `session/request_permission` and `tool-started` emission.
