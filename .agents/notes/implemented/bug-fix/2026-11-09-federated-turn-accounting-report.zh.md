---
kind: bug-fix
date: 2026-11-09
status: implemented
---

# 外部轮次自己上报路由容量

## 问题

路由到外部 Harness 的轮次里，输入框的上下文表盘不显示，统计面板也没有 token 合计。这两个界面读的都是 Host 投影：表盘需要 `contextPressure`（分子来自 usage 采样，分母来自 `request/context` 行），统计面板需要 `tokenUsage` 与 `sessionStats`。

`request/context` 由 DSH 自己的 agent loop 在发起模型请求时写入。外部腿不发这个请求：产品用自己的 agent loop，容量在它自己的目录里解析。于是分母从来不存在，而 `contextOccupancy` 要求分子与窗口同时存在，返回 null，表盘被整个隐藏。不是配置错了，是这一行根本没有生产者。

## 决定

每个产品用一条 `accounting` 事件上报本腿的路由容量，projector 把它写成该腿的 `request/context` 行。数据源取决于产品把数字放在哪：

- **Claude Code** 在 SDK 结果的 `modelUsage` 里结算，这是 SDK 唯一公布窗口的地方。一轮可能用到多个模型，取其中最大的窗口：压力分子是整请求口径，配一个更窄模型的窗口会把占用率算高。
- **Codex** 在 `thread/tokenUsage/updated` 上以 `modelContextWindow`（或 `model_context_window`）上报，根、`last`、`total` 三处任取其一。
- **ZCode** 每轮什么都不报。它的端点注册表——本插件本来就为推理等级读的那个文件——在每条 `modelMatch` 规则的 `config.properties.contextWindow` 上带着窗口，所以目录行携带它，轮次在第一条腿之前上报。注册表没有命名的模型不带窗口，该路由的表盘保持隐藏，而不是发布一个零分母。

projector 按路由变化写一次，而非每步一次，且只在已知窗口时写：没有窗口的行帮不了投影，只会让会话记录变长。它还自己记住最后写过的行，因为 Session 折叠可能还没追上刚追加的行，否则下一个 Step 会重复写。

## 结果

表盘与统计面板对外部轮次直接生效，两个前端一行未改：它们读的仍是 DSH 轮次喂的同一批投影。窗口按路由走，所以一轮里换模型时分母跟着分子一起变。

既没有每轮窗口、也没有目录容量的产品，表盘仍然不显示。这是正确结果——没有容量的占用率只是一个编出来的百分比。
