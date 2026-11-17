# Agent Note: 联邦 Harness 运行时

Status: implemented

[English](2026-09-10-federated-harness-runtime.md) | 中文

## 问题

用户会在 DSH、Codex 与 Claude Code 之间切换，因为每个产品都在自己的原生 Harness、设置、工具和账户能力下表现最佳。把所有模型都接入同一个第三方 API 端点会丢失产品专属行为，而各自独立的产品记录又使 DSH Web 与移动客户端无法显示同一条共享对话，也无法回答原生审批和提问请求。

该集成需要一条持久 DSH 时间线，同时不能替代原生产品 Session。它还必须保持已发布 DSH Session JSONL 有效，避免重新实现 Skills 或 MCP 配置，保留受管进程归属，并防止 DSH 模型再次执行已路由到外部的请求。

## 决策

插件使用联邦 Session。根 DSH Session 负责共享聊天记录与客户端同步。Codex 负责一个可恢复的原生 thread，Claude Code 负责一个可恢复的原生 session，工作区与 Git 状态负责文件事实。工作区 sidecar 连接这些权威来源：`dsh.handoff.v1.json` 携带有界 DSH 历史与完整当前输入，`state.v1.json` 携带所选 Harness、模式、cursor 和原生 binding。

`/harness` 命令为下一轮选择 `dsh`、`codex` 或 `claude`，以及 `default` 或 `plan`。路由器在下游 listener 之前参与 `agent/pre-step`。返回 DSH 时，通过[原生交接检查点](../bug-fix/2026-11-13-federated-native-handoff.zh.md)缩减超大的外部历史，再委托输入准入。已接受的外部路由会写入交接文件、运行一个原生轮次、把产品流投影为标准 DSH `step/*`、`user/message`、`assistant/message`、`tool/call` 和 `tool/result` 事件、保存返回的原生 binding，并返回 reject 决定。Agent loop 仍负责 `turn/*`，拒绝则防止重复的 DSH 模型请求。

Codex 使用锁定的 `@openai/codex` app-server 协议与持久 `thread/start` 或 `thread/resume`。Claude Code 使用官方 Agent SDK 和持久 session，并把 SDK 启动的每个进程都交给 `ctx.subprocess`。两个提供方都保留原生配置与身份验证。其审批和结构化输入回调会在可用时使用 DSH approval 与 question 服务。

Projector 会分配带提供方前缀的工具 id，把每个结果与准确的调用序号配对，嵌入完整 assistant stream 记录，并拒绝没有可见 assistant 文本的原生成功轮次。一个 step 只发布一条 assistant 消息：产品作为独立 item 报告的旁白会与同一 step 中随后的工具调用合并，而在这条消息之后到达的内容会开启下一个 step；DSH 聊天界面只保留 step 的最后一条消息，这正是那里出现第二条消息就会隐藏第一条的原因。提供方失败时，会先为未完成工具写入错误结果并关闭合成 step，再传播失败。Sidecar 写入按 Session 串行执行，通过原子 rename 发布，并在 POSIX 系统上仅允许 owner 访问。

现有一次性 Codex 与 Claude Code subagent 提供方继续保持独立。它们执行隔离的委派任务并返回最终子任务结果；本插件路由根 Session、持久化原生产品上下文，并把中间 assistant 与工具事件投影进共享时间线。

## 曾考虑的替代方案

**通过 DSH 的 LLM adapter 路由所有模型。** 这种方式保留统一请求协议，但会丢失原生 Harness Session、产品工具、审批、设置和产品专属能力。插件改为驱动各官方 Harness。

**把原生 transcript 作为唯一事实来源。** 原生日志具有不同的生命周期和持久语义，而且完成后再导入无法服务实时审批或客户端。插件在 DSH 发起的原生轮次运行期间写入标准 DSH 事件，同时保留原生日志作为产品上下文。

**把 Skills、MCP 和产品设置复制进通用 schema。** 副本会发生漂移，也会让插件成为另一个配置权威。每个 Harness 读取自己的原生配置，而各产品已支持的公共文件由共享工作区提供。

**使用插件专属 transcript 代替 DSH Session 事件。** 现有客户端将需要第二套 renderer，后续 DSH 轮次也无法通过普通 Session surface 派生模型历史。Projector 改用核心事件类型与通用工具卡。

**在第一个提供方中直接连接 Codex Desktop。** Desktop 负责受管 CLI app-server 无法公开的能力，包括 computer use。提供方接口预留 `attached-native-host`，但已交付 Codex 提供方继续由进程管理，并把该能力报告为 unavailable。

## 验证

单元测试覆盖 sidecar 校验与并发更新、交接构造、assistant stream、工具配对与失败清理、Codex item 与 app-server 映射、Claude SDK 消息映射、外部轮次路由、提供方释放、命令行为以及真实 Loader 配置拒绝。包级 typecheck、test 与 build 命令无需产品账户或真实模型 API 即可运行。

## 后果

DSH 客户端会收到一条包含外部 assistant 与工具活动的持久对话，同时 Codex 与 Claude Code 保留依赖原生 Harness 的上下文与能力。切换回 DSH 后，保留短的投影历史，超大历史则由所配置的交接检查点替换；原事件仍在日志中。切换回某个产品后，恢复其原生 binding。

首版仅同步从 DSH 发起的轮次。它不会 tail 原生客户端独立产生的轮次，不会发布 token 级 live chunk，不会把生成图片路径接纳为持久 DSH attachment，不会从原生 transcript 文件修复缺口，也不会连接 Codex Desktop。取消或失败后不会回滚原生工具副作用。这些取舍使当前行为保持单一明确的责任方，并为 transcript synchronizer、客户端 renderer、attachment 与 attached native host 留下兼容扩展点。
