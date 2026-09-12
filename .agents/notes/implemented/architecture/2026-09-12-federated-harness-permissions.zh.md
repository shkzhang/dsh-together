# Agent Note：联邦 Harness 的权限与自动审批

Status: implemented

[English](2026-09-12-federated-harness-permissions.md) | 中文

## 问题

DSH 的权限控制由两个只记录不投影的旋钮组成：会话的 `sandbox/mode` 与 `approval/policy`，客户端把它们打包成「仅可查看 / 工作区内修改 / 完全权限」，用户还能自行添加带自动裁决 answerer 的预设。但插件把 Codex 与 Claude Code 的沙箱、审批策略、permission mode 都写死在 Bundle 配置里，于是切档只影响 DSH 自己的轮次；同时自动审批只能靠外部 gate 插件。审批请求本身也不带工具参数，审批方看不到被审的命令。

## 决策

**一个快照、一张翻译表、一条不变量。** 每轮开始时把会话的两个旋钮与选中的预设折叠成 `HarnessPermission`，再由各 provider 翻译：Codex 在 `thread/start` 带 `sandbox`，并在每个 `turn/start` 重申 `sandboxPolicy`/`approvalPolicy`，所以中途切档下一轮立即生效；Claude Code 推导 permission mode（只读 → `dontAsk`，工作区 → `default`，完全 → `bypassPermissions`，plan → `plan`），只读档还会直接移除 Edit/Write 工具，使任何预授权规则都无法绕过。不变量是：原生沙箱或权限模式**永远不比对应的 DSH 旋钮更宽**。`codex.sandbox`、`codex.approvalPolicy`、`claude.permissionMode` 因此从 Bundle 配置中移除，DSH 的权限控制成为唯一真源。

**审批收口在 DSH，审查器内置在插件里。** 插件在 `approval/request` 瀑布上（`prepend`）注册自己的审查器：命中黑名单直接拒绝、命中白名单直接放行，否则用配置的模型（默认 `gpt-5.6-luna`）按 Codex 审批审查器的决策维度（可逆性、影响半径、任务意图、敏感性）判断，并要求只输出一个 JSON 结论；超时、失败或解析不出结论一律转人工，任何一条路径都不会因为失败而放行。触发条件是三条同时成立：会话预设命中 `autoApprovePresets`（默认 `auto-approve`）、插件设置里启用、且审批策略为 `ask`（`never` 在审批服务内部就短路，answerer 看不到请求）。

**被审动作来自 Session 日志。** 审批请求只带工具名与理由，不带参数，所以审查器按 `callId` 回查 `tool/call` 事件，取回真实命令或路径；在自己调用落日志之前就作答的门控则直接交上序列化后的参数（见[后续决策](2026-09-13-federated-harness-tool-verdict.zh.md)）。工具卡片里的结论按原生 `callId` 匹配审查记录，匹配不到再用被审动作原文精确匹配（DSH 记录的 call id 与原生 id 可能不同）。审查记录先落 `reviewing`、结论后落 `approved/denied/escalated`，同时写 `$DSH_HOME/federated-harness/auto-approve-audit.jsonl`，进程重启后回填索引，因此历史行照样显示结论与理由。设置面板（模型、系统提示词、黑白名单、超时、token 上限）通过 `/api/federated-harness/auto-approve` 读写，路由在 `webServer` 服务就绪后挂载。

## 影响

切档现在贯穿所有路由：DSH 轮次受各自旋钮约束，外部 Harness 受翻译后的原生边界约束，审批始终回到同一个 DSH 决策点。自动审批不再依赖外部 gate 插件；两者同时安装时由注册顺序决定谁先作答（插件自己注册在最前）。审查器看的是申请加上有上限的授权证据——系统提示词、沙箱模式、工作目录、工具名、被审动作、申请理由，再加一段有截断的对话与本次会话最近几条已结算结论——因为看不到用户请求的审查器分不清「朝着用户请求走的一步」和「没有任何授权的动作」（见[后续决策](2026-09-13-federated-harness-tool-verdict.zh.md)）。

## 验证

插件 typecheck、构建与 91 条用例通过，覆盖快照折叠、Codex/Claude 翻译钳制、结论解析、黑白名单短路、失败转人工与审计回填。实测：设置面板在 Web 端显示默认模型 `gpt-5.6-luna` 与默认提示词；会话切到「自动审批」后请求写入工作区外的家目录文件，DSH 沙箱拒绝并向 DSH 申请提权，插件审查器以 `gpt-5.6-luna` 判定 **拒绝 / 高风险** 并给出理由（“写入工作区之外的家目录文件，超出当前任务范围并需扩大权限……”），时间线在工具调用处渲染出审查行，重启后该记录仍可按被审动作查询到。

**原生工具同样发问。** 与 Codex 审查族重合的 DSH 原生工具（任一种 MCP 桥注册的 MCP 工具）原本没有任何审批，同一个动作在一条路由上会问、在另一条上却静默执行。路由器现在注册 `tools/pre-execute` 监听器，把下游的 allow 按配置的名称前缀（默认 `mcp__`）升级为 ask，使该调用进入与外部 Harness 相同的审批链。
