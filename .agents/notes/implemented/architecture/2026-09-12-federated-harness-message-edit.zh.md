# Agent Note：联邦 Harness 消息编辑

Status: implemented

[English](2026-09-12-federated-harness-message-edit.md) | 中文

> 已被[联邦 Harness 移除消息编辑](2026-09-15-federated-harness-drop-message-edit.zh.md)取代：插件不再实现编辑，因此这篇笔记记录的是已移除的设计。

## 问题

用户写下的最后一条消息常常需要重发一次，而 DSH 之前没有这个能力。手工纠正只能在旧消息旁边再发一条：对话记录同时显示两个版本，模型也会读到两份。Session 日志按设计是只追加的，而每个产品又各自保有自己的原生历史，因此一次编辑要同时改写三个视图：DSH surface、对话记录与原生会话。

## 决策

插件用 `conversation.chat.node` 的 `user` key 注册自己的用户行：沿用原生气泡并新增**编辑**操作，点开后进入行内编辑器，提交 `/harness edit <文本>`。命令把 `pendingEdit` 写入 Session sidecar——替换文本、被编辑轮次占用的 surface 区间，以及该轮次的原生身份——由下一轮消费。

三种路由共用一套形状：编辑后的消息以普通 `user/message` 追加，另有一个空插件节点承载 surface replacement，用来抹掉被改写轮次产生的行。空的 `system/message` 不投影出任何 wire message，因此模型只读到替换后的内容，客户端仍保留一条普通用户行。DSH 路由在 `agent/pre-step` 追加该节点，因为循环会自行认领并追加输入批次；外部路由通过 `DshTurnProjector.begin` 追加，两次追加都由它掌握。

随后各产品在接口允许的范围内丢弃原生轮次。Codex 回滚线程（`thread/revert`，传入被替换的 turn id）。Claude Code 从被替换 prompt 之前的那条 chain entry 续接（`resumeSessionAt` 与 `resumeDropsTurn`），由 CLI 精确 fork 到该轮次之前；当被丢弃区间含有本插件从未观察到的条目时 CLI 会拒绝，此时按文档回退为完整会话续接并记录日志，不做重试。

## 影响

日志仍然只追加：一次编辑新增一个轮次与一个 replacement，不就地改写任何内容。对话记录与模型可见 surface 重新一致，这需要一处客户端修复：chat assembler 不再为起始节点被 replacement 覆盖的 Context 生成行，并连带丢弃该轮次的收尾行。该修复位于上游本地分支 `codex/hide-replaced-transcript-rows`（提交 `18bbfa46f7` 与 `617dfcf026`）。

被改写的轮次会再次显示 `system-prompt` 卡片，因为只要 replacement 重启了请求序列，DSH 就会重复展示请求提示词。当被改写的轮次本身就是原生会话的第一轮时，没有更早的 chain entry 可供 fork，Claude 会继续完整会话并保留该轮次；对话记录仍会丢掉它。

## 验证

插件 typecheck 与 75 条 Vitest 用例通过，覆盖编辑后的消息与 replacement 形状、DSH 路由消费排队编辑、Claude 截断参数、mapper 的 chain entry 跟踪，以及 sidecar 对新身份的校验。客户端包 425 条用例通过，其中新增两条 assembler 用例覆盖被覆盖行与收尾行。

实际验收按路由各跑一个 Web 会话，并使用 Profile 中的模型。DSH（`deepseek-v4.1-flash`）：改写轮次替换了前一轮，会话日志中出现一次 replacement 与新轮次。Codex（`gpt-5.6-luna`）：编辑后的行替换了原行，追问此前让它记住的数字返回编辑后的值，说明原生线程已丢弃被替换的轮次。Claude Code（`deepseek-v4.1-flash`）：编辑两轮中的第二轮后，会话回答一共让它记住过两个数字（若被替换轮次仍在则为三个），且 sidecar 记录了供下次编辑使用的 `promptUuid`、`rewindToUuid` 与 `lastUuid`。
