# Agent Note: Preview images in CUA tool results

Status: implemented

English | [中文](2026-11-27-cua-tool-image-preview.zh.md)

## Problem

The Codex adapter flattens MCP image blocks into JSON lines in tool-result text. The generic tool card prints these lines verbatim, although the Session still holds the complete images.

## Decision

Use an exact `mcp__cua_repl__js` toolview in the plugin. Interpret raster blocks only in the expanded result and preserve their order relative to text. Render only bounded raster data with matching MIME and byte signatures; invalid blocks show an unavailable label.

## Alternatives considered

A generic Host image renderer would handle more MCP tools, but it would not on its own give historical text-only tool results a preview. The exact keyed view avoids changing the stock Host or taking over unrelated tool cards on that path.

## Consequences

The same view handles live and replayed results without re-encoding attachments or rewriting Session events. Model input and the persisted payload are unchanged. New MCP image tools need an explicit view or generic Host support.
