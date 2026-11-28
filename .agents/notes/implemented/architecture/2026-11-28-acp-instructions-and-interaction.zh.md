# Agent Note：协商 ACP 指令和客户端交互

状态：已实现

[English](2026-11-28-acp-instructions-and-interaction.md) | 中文

仅在 Agent 声明能力时使用 [ACP 会话接口](https://agentclientprotocol.com/protocol/v1/session-setup#system-prompt) 的 `systemPrompt` 追加模式。创建、加载和续接时发送指令，不在普通消息里重复。交接摘要和当前输入留在提示词轮次。ACP 未声明能力时保留回合前缀。ZCode v4.0.0 的会话创建、续接和发送接口没有追加参数；内部覆盖项会替换原生指令，不适用。

只在 OpenCode 运行回合时声明会话表单 [elicitation](https://agentclientprotocol.com/protocol/v1/elicitation)，目录探测不声明。问答工具和首次选择网页搜索提供方都走这个接口。仅在当前 DSH 轮次呈现支持的非凭据字段，并返回原始选项值。不启用 URL 模式，不把表单当成权限审批。

Copilot 接受 ACP 客户端提供的 HTTP MCP 服务。为各 DSH stdio 桥创建随轮次存在、带鉴权的回环入口，转发原有工具列表、调用和结果，并随轮次关闭监听和子进程。两种传输的执行入口都检查工具是否在公布的列表中。不修改原生 Harness 沙箱，不绕开 DSH 宿主审批。
