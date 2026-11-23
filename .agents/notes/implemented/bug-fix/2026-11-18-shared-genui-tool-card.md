# Agent Note: shared GenUI tool cards

Status: implemented

English | [中文](2026-11-18-shared-genui-tool-card.zh.md)

## Decision

An MCP success receipt does not acknowledge a desktop render. Only for the shared GenUI tool, the projector records the `render_ui` name and uses the agent-scoped native presenter to produce result metadata after a successful receipt. It retains the MCP tool name and receipt without sending the card back to the model or executing the tool on replay.
