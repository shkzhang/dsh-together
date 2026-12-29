# Agent Note: 延迟 MCP 工具暴露与代理调用

Status: implemented

[English](2026-12-29-deferred-mcp-tool-exposure.md) | 中文

## 问题

当 `dsh-together` 通过联邦 `dsh` MCP 服务器共享大量 DSH 插件工具与桥接 MCP 工具时，全量 Eager 注入工具 Schema 会撑爆带固定定制 Token 预算的外部 Harness。特别是 Antigravity ACP 将 Skills、Subagents 与 Eager MCP Schema 共享在 20,000 Token 预算内：直接全量暴露约 90 个工具会触发静默截断，导致体积较大的工具与用户 Skills 被丢弃；而退回 Antigravity 自带懒加载 `call_mcp_tool` 包装器又会遇到上游缺陷（自动压缩后粘性 HTTP 400、嵌套参数异常、审批信息残缺）。

## 决策

在 `src/tool-exposure.ts` 中引入按 Harness 配置的工具暴露策略，支持三种模式：

1. **`direct`**（默认，适用于具备原生工具搜索或无 Eager 截断问题的 Harness）：`federated-mcp.mjs` 在 `tools/list` 全量声明所有已启用的内置与共享工具。
2. **`deferred`**：`federated-mcp.mjs` 初始仅声明精简核心集（`dsh_context_read`、`dsh_notes_*`、`dsh_skill_read`、`dsh_open_file`、`dsh_session_query`、`dt_present`）加 `dsh_tool_search`；搜索命中后按需解锁并通过 `notifications/tools/list_changed` 刷新工具列表。
3. **`deferred-proxy`**（当前为 `antigravity` 启用，未来任何 Harness 只需在 `HARNESS_TOOL_EXPOSURE` 改动一行即可接入）：`federated-mcp.mjs` 保持 `tools/list` 静态精简（核心集 + `dsh_tool_search` + `dsh_tool_call`）。模型先用 `dsh_tool_search`（单次响应上限 8,000 字节）检索隐藏工具及参数 Schema，再经 `dsh_tool_call` 代理执行；同一对话中已知工具名与 Schema 后可直接复用 `dsh_tool_call` 无需重复搜索。目标工具报错时，`dsh_tool_call` 会附带有界的 `Expected inputSchema` 以便上下文压缩后自愈。

为保证交互卡片、权限门控与回执恢复完全透明：

- `unwrapFederatedProxyCall` 将 `dsh_tool_call`（含带引号的特殊键名）还原为真实目标 `mcp__dsh__<wireName>` 与内部参数。
- `acpToolDisplay`、ACP `session/request_permission`、`evaluateWorkspacePermission` 与 `SharedToolEventMapper` 均先解包代理调用，再做卡片展示、权限判定、用户审批与回执替换，因此代理调用仍原地渲染为原生 DSH 工具卡片。
- Antigravity 继续发送 `_meta.antigravity.eagerMcpServers: ['dsh', ...]`，但实际加载的仅是约 10 个核心工具（约 9.5 KB），远低于 20,000 Token 预算上限。
- 提示词与 `dsh_tool_search` 不再写死示例插件名：`writeSharedToolsManifest` 通过 `resolveToolBundleHints` 为每个共享工具附带所属插件/MCP 的 `group`、`plugin` 包名与过滤后的 `package.json` `keywords`；`toolExposurePrompt`（上限 260 字符）和 `dsh_tool_search` 描述（上限 180 字符）按当前会话实际激活的隐藏类别动态生成大类引导并在超长时以 `(+N more)` 截断，`dsh_tool_search` 搜索打分同时匹配 `group`、`plugin` 和插件 `keywords`。

## 考虑过的替代方案

- **维持全量 Eager 并压缩描述文案**：仍随用户安装的插件与 MCP 数量线性增长，后续安装新工具会再次溢出。
- **依赖 Antigravity 原生懒加载**：会命中上游 `call_mcp_tool` 传输缺陷，且模型缺乏开箱即用的工具发现引导。
- **对 Antigravity 使用 `deferred`（`list_changed`）**：会话建立时固化 Schema 的客户端未必能可靠热更新动态工具列表；`deferred-proxy` 保持列表静态，同时保留 `deferred` 模式供支持动态列表刷新的其他 Harness 使用。

## 影响

Antigravity 会话既保留了完整 DSH 工具生态的可达性，又不再超出 20,000 Token 预算或挤掉 Skills，同时规避了原生懒加载包装器的缺陷。其余 Harness 默认保持 `direct` 不变，后续可按需切换至 `deferred` 或 `deferred-proxy`。

## 验证

- `tests/tool-exposure.spec.ts` 覆盖策略解析、启动参数、提示词生成、代理调用解包、ACP 展示、原地回执恢复、只读/工作区权限判定及双语 UI 元数据。
- `tests/federated-mcp-server.spec.ts` 覆盖 stdio JSON-RPC 端到端行为，包含 `deferred-proxy`（精简列表、搜索打分与 8 KB 预算、代理转发、`toolSummary` 剥离、引号键还原、错误自愈 Schema）与 `deferred`（`notifications/tools/list_changed` 动态解锁）。
- `tests/acp-provider.spec.ts` 验证 Antigravity 在 `session/request_permission` 与 `tool-started` 事件中正确解包 `dsh_tool_call`。
