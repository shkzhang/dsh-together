# Agent Note: Unresolved search citations

Status: implemented

English | [中文](2026-11-20-unresolved-search-citations.zh.md)

## Decision

Codex search records can expose only query actions, without the source URLs for `turn…` references. The browser layer renders an unavailable-source label for complete search tokens in assistant prose without inventing links or rewriting historical messages. The hosted client has no assistant text transform; the fallback uses `[data-conversation-content]` and `[data-chat-flow-kind="assistant-step"]` from the host. If either anchor disappears, it leaves the original transcript display untouched.
