# Agent Note：无法解析的搜索引用

Status: implemented

[English](2026-11-20-unresolved-search-citations.md) | 中文

## 决策

Codex 搜索记录可能只提供查询动作，不提供 `turn…` 引用对应的来源链接。浏览器仅在助手正文中将完整搜索标记显示为来源不可用，不猜测链接，也不改写历史消息。宿主没有助手正文转换接口，兼容层使用宿主的 `[data-conversation-content]` 和 `[data-chat-flow-kind="assistant-step"]` 锚点；任一锚点缺失时保留原有显示。
