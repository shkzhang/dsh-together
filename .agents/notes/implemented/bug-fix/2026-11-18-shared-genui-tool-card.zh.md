# Agent Note：联邦 GenUI 工具卡

Status: implemented

[English](2026-11-18-shared-genui-tool-card.md) | 中文

## 决策

MCP 成功回执不是桌面渲染确认。仅对已共享的 GenUI 工具，投影器将调用名映射为 `render_ui`，并在收到成功回执后以该代理的原生展示函数生成结果元数据。保留原始 MCP 工具名和回执；不向模型重复发送卡片，也不在重放时重跑工具。
