---
kind: bug-fix
date: 2026-11-09
status: implemented
---

# 被拒绝的共享工具会说明被拒的原因

## 问题

在 `auto-approve` 预设下，外部 Harness 收到的共享 DSH 工具结果是 `Error: DSH tool failed: Tool batch execution failed`，另一次调用是 `DSH tool failed: unknown error`。用户只看到「工具失败了」，看不到任何原因；而同一轮里更早的 notes/context/skill 桥接调用是成功的。

## 原因

联邦 MCP server 与宿主 runtime 之间有两处独立的「信息丢失」。

1. **宿主写 `text`，server 读 `error`。** `executeSharedToolRequest` 有两种失败写法：通用注册表路径写 `{ ok: outcome.ok, text: outcome.text }`，专用路径同样写 `{ ok: false, text }`，只有 `catch` 分支写 `{ ok: false, error }`。MCP server 读的是 `response.error ?? "unknown error"`，于是所有以 `text` 到达的拒绝——包括 auto-review 网关自己那句 `Auto review rejected tool "…"; its body was not executed`——都被替换成了 `unknown error`。
2. **宿主压平了包装错误并丢掉 cause。** 注册表把 drain 批次包进 `ToolBatchExecutionError`，它自己的消息只说明「包装层」；工具真正失败的原因挂在 `cause` 上。catch 分支只上报 `error.message`，所以用户看到的唯一那句话是 "Tool batch execution failed"，什么也没指明。

这两处彼此独立，合起来让真正发生的事情无法辨认：包装错误的消息留下了、原因没留下；以 `text` 到达的拒绝变成了占位词。底层事件究竟为何，本文并未确证——这次修复的意义是让下一次失败把原因报出来。

## 决定

- `mcp-server/federated-mcp.mjs` 依次读 `error`、再读 `text`、最后才用占位词，拒绝信息无论写在哪个字段都能保住。
- `describeFailure()` 沿 `cause` 链上行（最多五层、只保留不重复的消息），响应里带回整条链，包装错误不再抹掉原因。

## 结果

以 `text` 说明原因的拒绝，现在带着它自己的话到达 Harness，不再是 `unknown error`；被包装的失败会带回 `cause` 链，所以 `Tool batch execution failed` 之后会跟上批次失败的原因。这次修复不改变调用是否执行，只让失败变得可诊断，而不是看起来像内部崩溃。

`dshToolCatalog()` 此前读注册表时没有传作用域，而执行时用的是本回合的 agent。只注册在 agent 层上的工具因此可能被列给模型、执行时又解析成未知工具。现在清单与执行使用同一个 agent 作用域。
