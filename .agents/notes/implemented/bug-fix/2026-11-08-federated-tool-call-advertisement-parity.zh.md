# Agent Note：一次工具调用只有一种渲染——`tool/call` 行复制它所继续的那条广播

状态：已实施

[English](2026-11-08-federated-tool-call-advertisement-parity.md) | 中文

## 原因

一份联邦 Session 无法加载，报 `SessionFormatError: tool/call claude:call_… does not match one advertised tool call`。v4 读取器把每条 `tool/call` 行与广播它的 assistant 消息里的 `tool-call` 块配对，要求名字与参数文本完全一致。

Claude 适配器用两种不同渲染生产了这两半：assistant 消息携带产品自己的视图——原生名 `Bash`、`JSON.stringify(input, null, 2)` 参数；工具事件携带 projector 由 `dshToolCall` 构建的 DSH 视图——名字 `bash`、紧凑参数。projector 又从事件写行，于是日志把同一个调用的两种拼写都存了下来。受影响 Session 完全不可读：`session-bb8b8cb2…` 的 Claude 路由轮次中共 119 个调用；整套安装里再没有别的 Session 含 Claude 调用，这正是问题只在那一份暴露的原因。

ZCode 与 Codex 适配器不受影响，原因值得记录：它们的 assistant 消息只带散文，调用由 projector 自己从工具事件广播——单一来源，因此单一渲染。

## 决定

以广播为准。`DshTurnProjector` 记录它发布的每个 `tool-call` 块的名字与参数文本，并从该记录写 `tool/call` 行，因此无论产品另外报告什么，行都不可能与其上方的消息矛盾。Claude 适配器用一个 `dshToolCall` 结果渲染两半，并用 `JSON.stringify` 序列化块的参数——与行相同的渲染；卡片仍显示 DSH 工具名与规范化参数，模型历史携带同一个调用。

`scripts/repair-advertised-calls.mjs` 修复已经写出的日志：把每条广播改写为其 `tool/call` 行最终采用的渲染——DSH 工具名与紧凑参数，也就是本安装里其它所有 Session 存储的写法——并且只有官方 session-format catalog 能把结果读回来时才替换；原件保留在旁边。

## 验证

`tests/projector.spec.ts` 投影一个事件渲染与广播不一致的调用，然后用官方 catalog 以 `recovery: 'strict', validation: 'current'` 重开该 Session；去掉 projector 改动后，存储的行保留事件的渲染。Claude 映射测试钉住两半的单一渲染。全量测试、typecheck 与 build 通过。此处修复的真实日志重新校验为 2802 个事件，且只有 `tool-call` 块的名字/参数文本变化——调用 id、行顺序与其它每一行都逐字节相同。
