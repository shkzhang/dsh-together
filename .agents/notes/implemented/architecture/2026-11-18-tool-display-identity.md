# Agent Note: tool identity in conversation rows

Status: implemented

English | [中文](2026-11-18-tool-display-identity.zh.md)

The keyed conversation slot uses the wire name. Translate the visible label, not the stored call. A registered name under `mcp__dsh_federated__` identifies a bridge call. For a bare `dsh_*` id, require the external projector's `codex:`, `claude:`, or `zcode:` call-id prefix: native DSH also registers the notes tools. Check this rule when adding another projector. Settings list available tools rather than calls, so their icons have no source badge.

A keyed registration replaces the entire view. Leave native `render_ui` and other specialized views with their owners to preserve their interactions on replay.
