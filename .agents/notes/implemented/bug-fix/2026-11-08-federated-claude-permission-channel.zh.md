# Agent Note: 让 Claude 的控制通道活着——锁定等 run 结束才关 stdin 的 Agent SDK

Status: implemented

[English](2026-11-08-federated-claude-permission-channel.md) | 中文

## 问题

一个走 Claude 的会话在轮内突然不再申请授权：每个需要审批的工具调用都返回 `Error: Tool permission request failed: AbortError: Stream closed`，而插件自己的审查员一次都没跑过。`session-e9262bcc…` 的第二轮第 13–93 步共 39 次调用以该错误失败；这些 callId 在 Session 日志里没有 `approval/asked`，在 `~/.dsh/federated-harness/auto-approve-audit.jsonl` 里也没有任何记录；而同一会话的第一轮有 45 次模型审阅，每次约一秒落定。审查员与审批流水线都正常，请求根本没有离开产品。

这句话出自 Claude Code CLI 自己：`structuredIO.sendRequest` 在 `inputClosed` 已置位时 `throw zi("Stream closed")`（`AbortError`），权限包装层再把它变成 `Tool permission request failed: …`。`inputClosed` 意味着 CLI 的 stdin——把 `can_use_tool` 请求送进宿主的唯一控制通道——已经 EOF，因此 `canUseTool` 从未被调用。

stdin 被关掉，是因为宿主持有的提示流结束后，Agent SDK 会结束它。`@anthropic-ai/claude-agent-sdk` 0.3.263 在进程的**第一个** `result` 帧就结束（`firstResultReceived` / `waitForFirstResult` / `transport.endInput`）。而只要存在续跑——后台 shell 的 task 通知、后台 subagent、排队消息的 ack——CLI 在那个帧之后仍在运行，这些续跑里的每一个需要审批的调用都会在本地静默失败。上游把这一类记为 [anthropics/claude-agent-sdk-typescript#376](https://github.com/anthropics/claude-agent-sdk-typescript/issues/376) 与 [#384](https://github.com/anthropics/claude-agent-sdk-typescript/issues/384)；[#385](https://github.com/anthropics/claude-agent-sdk-typescript/issues/385) 是同一通道被 ack 结果关掉。

## 决定

把 `@anthropic-ai/claude-agent-sdk` 锁定在 **0.3.319**。它把「等第一个结果」换成 `waitForRunEnd()`。宿主结束提示流后，SDK 等当前 run 的 `session_state_changed: idle` 或有界兜底到达后才关闭 stdin。这保护当前 run 尚未完成的控制请求，但不会为 idle 之后才到达的 Monitor 通知保持通道开放。

[连接生命周期决策](2026-11-11-federated-claude-background-lifetime.zh.md) 负责提示流保留、前台结算和后续后台运行。SDK 锁定仍是必要的兼容策略，但一次前台审批冒烟不能证明后台通道安全。

## 考虑过的替代方案

**保留 SDK 0.3.263。** 它在首个结果处关闭 stdin，可能早于当前 run 的权限请求结束。

## 影响

SDK 升级需要生命周期验证。宿主仍必须负责提示流何时结束；升级 SDK 不能代替这项责任。

## SDK 锁定验证（2026-11-08）

- `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`、插件 vitest 套件与 `node scripts/build.mjs` 在 SDK 锁定改动上通过；在隔离 worktree 里唯一的失败是两个 `codex-reconnect` 用例，它们需要写 `~/.codex/config.toml`，而该处 sandbox 拒绝写入。
- 针对已安装的 0.3.319 CLI 与 SDK 做过一次真实冒烟（流式 `query()`、`permissionMode: 'default'`、一个需要决策的 `Write`）：`canUseTool` 为 `Write` 触发，turn 以 `success` 落定。
- 已部署到 `~/.dsh/local-plugins/federated-harness`（lib、清单、lockfile、两个 `@anthropic-ai` store 目录，以及 `@anthropic-ai/claude-agent-sdk` 链）。运行中的桌面应用仍持有启动时的 bundle，重启后生效。
