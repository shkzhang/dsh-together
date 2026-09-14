# Agent Note：联邦 Harness 的同轮引导提示词

Status: implemented

[English](2026-09-11-federated-harness-steering.md) | 中文

## 问题

一个联邦轮次就是一个 DSH step，因此 agent loop 自己的引导边界——下一次 `agent/pre-step`——只会在产品已经结束原生轮次之后才到来。用户在 Codex 或 Claude Code 仍在工作时发送的消息因此要等到一个全新轮次，而正在运行的轮次看起来像是忽略了用户。

## 决定

`HarnessTurnRequest` 携带一个 steering registrar。能够在活跃轮次内接收输入的产品会在原生轮次存在后用它注册一个 sink：Codex 以活跃轮次 id 作为前置条件发送 `turn/steer`，Claude Code 则把 SDK 用户消息推入在整个轮次期间保持打开的流式 prompt。外部轮次运行期间，runtime 监听 `agent/inbox/inserted` 中属于该 Session 的 next-step 输入；被已注册 sink 接受的消息会离开 inbox，projector 将其作为普通用户消息追加，因此对话记录会显示它被发送的位置，一轮也仍然只是一轮。被拒绝的 sink——原生轮次已先结束，或该轮类型不接受同轮输入——会把这则消息放回同一个 inbox 的队首，由下一步执行它，因此不会丢失任何内容。

steering sink 随其轮次失效。两个产品在原生轮次结束后都会拒绝输入，而 runtime 会恢复该消息而不是报错，因此与轮次结束竞争的引导只会多花一个 step，而不会丢掉输入。

## 影响

steering 不新增核心事件，也不修改 Session 格式：inbox 及其 splice 仍是待处理输入的唯一权威，轮次边界仍由 DSH 拥有。被引导的文本通过产品自身的原生 session 对模型可见，并作为普通 `user/message` 追加到 DSH 对话记录，因此两份历史描述同一段对话。从未注册 sink 的产品保持原有行为：中途输入只是下一轮。

## 验证

插件 typecheck 与 126 例 Vitest 套件通过，其中包括：活跃 sink 会把消息移出 inbox、被拒绝的 sink 会把它放回；Codex 协议测试断言了 `turn/steer` 请求与轮次结束后的拒绝；Claude 流式输入队列也有对应测试。针对受管 Codex Harness 的实机验收在 `sleep 20` 期间发送第二条消息：session log 中只有一次 `turn/end` 且包含三个 step，被引导的 `user/message` 位于两次原生工具调用之间，最终答复包含引导所要求的 `pwd` 输出。从 composer 停止同一 Harness 约九秒内结束该轮次。受管 Claude Code Harness 在其运行中的 query 内接受了一次引导，并在同一轮次内回答了两次请求。
