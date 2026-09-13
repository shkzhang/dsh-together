# Agent Note：产品自身的重试显示在 DSH 的重试行上

Status: implemented

[English](2026-09-13-federated-harness-product-retries.md) | 中文

## 问题

每条路由都会在轮次内部对上游瞬时故障重试，但只有 DSH 路由会说出来：官方客户端会从 DSH 的 `llm/retry` 链画出重试行，而 Claude Code 与 Codex 的轮次在整个重试窗口里毫无声音，只在最后抛出一次错误。产品其实都报了每一次尝试——Claude CLI 每次调度重试都会发 `system`/`api_retry`（`attempt`、`max_retries`、`retry_delay_ms`、`error_status`），Codex 会发带 `willRetry: true` 的 `error` 通知——但插件把两者都丢掉了。

## 决策

**把产品的重试搬到 DSH 自己的链上。** 新增的 `model-retry` Harness 事件有两个阶段（调度出的等待，以及等待之后开始的那次尝试）；投影器把它们记成会话的 `llm/retry` 与 `llm/retry-started`，共用同一个按轮次生成的 retry id，于是官方的 `model-retry` 行会实时渲染出尝试次数、产品公布的预算、等待时长与每次失败原因——不需要任何新的客户端界面。Claude 映射在理由里带上产品自己的尝试计数；Codex 不提供计数，于是它的行只带消息。

**这条链是记录，不是策略。** 除非产品公布了尝试预算，行一律以 `mode: 'always'` 追加，DSH 不会声称一个自己并不执行的边界；最终失败仍然是原来的失败行。

## 影响

三条路由的重试读起来一致，仍在等待网关的轮次会在等待期间说明原因。行报告的是产品自己说的内容：尝试计数可能与网关侧的计数不同，等待时长也是产品公布的而不是 DSH 测量的。

## 验证

插件 typecheck、构建与 105 条用例通过（新增：调度重试与其 started 阶段、连接失败原因、显示名优先解析规则）。Claude 路由对拒绝 `deepseek-v4.1-flash` 的网关实测：轮次开始 3 秒后出现重试行 `正在重试模型请求（1/1）`，最终失败在 178 秒——与 CLI 报告的尝试次数一致，且在轮次失败之前就渲染出来。
