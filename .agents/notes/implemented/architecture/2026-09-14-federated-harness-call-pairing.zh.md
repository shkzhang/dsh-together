# Agent Note：投影出的调用会扣住它之后的产品事件

Status: implemented

[English](2026-09-14-federated-harness-call-pairing.md) | 中文

## Problem

Codex 会并发上报 item。在触发本次修复的会话里：一条命令在等 DSH 的审批，第二条命令启动并完成，之后第一条命令的 cell 才报告 completed。投影器按事件到达位置直接写入：第二条命令的内容开了新的 Step，而第一条命令的结果落在它完成到达时开着的那个 Step —— 排在后面那条 assistant 消息之后。

于是日志里出现了 `tool/call` 写在更早 Step 的 `tool/result`（该会话中 turn 8 的 step 26 对 step 27，另有六对）。DSH 自己的会话不变式拒绝这种形态：tool result 必须能在同一 step 找到它的 tool call。所有会重建历史的提供方也都会各自"修复"它：`@earendil-works/pi-ai` 在遇到 assistant 消息而上一条调用仍打开时会插入一条 `No result provided`，随后又把产品真实输出照发一遍。Responses 请求里同一个 `call_id` 带了两条 `function_call_output`，网关回 `400 … Duplicate tool output for call_id: codex_exec-…`，该会话之后每一轮 DSH turn 都在生成任何 token 之前失败。

## Decision

`DshTurnProjector` 会为一个产品事件按下暂停，直到对话记录上已有的每个调用都拿到自己的结果。有调用打开时，`accept` 会排队：assistant 内容、后续 tool start、尚未登记调用的完成事件，以及被引导的用户消息；`publishStep` 在有调用打开时拒绝发布也不滚动 Step。因此一个 Step 只会在它自己声明的调用全部被回答后关闭，`toolCompleted` 在最后一个调用收尾的那一刻排空队列，被扣住的内容按产品上报的顺序开启下一个 Step。

终态路径不丢事件：`finish` 先排空队列再检查是否有可见回答；`fail` 先为产品从未收尾的调用补上结果，再排空，再为排空内容中新开的调用补结果——被中断的轮次里，被扣住的那批内容仍会进入对话记录。live delta、status 与 model-retry 行不进入模型可见面，保持各自的原生顺序。

## Consequences

在模型可见的历史里，调用与其结果相邻：两者之间不会出现 assistant 消息、后续调用或用户行，且每条结果都留在自己调用开启的那个 Step。代价是时间而不是内容：产品在更早的调用仍打开时上报的叙述文本与命令，会在该调用收尾时才进入对话记录，因此长命令会拖后它之后的持久行；等待期间文本 delta 仍照常流式显示，已开出的工具卡片保持运行中。

一个 Step 永远不会装两条 assistant 消息——客户端每个 Step 只保留最后一条——所以被扣住的内容总是开启下一个 Step，而不是并入已发布的那条。该规则与具体产品无关：Codex 与 Claude Code 都经由这个类投影。

## Verification

`node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit` 与 `node node_modules/vitest/vitest.mjs run` 通过（111 条测试；`codex-model-probe` 的 4 条失败早于本次改动，把改动 stash 后同样复现）。`tests/projector.spec.ts` 覆盖重叠调用的顺序、被扣住的引导消息，以及一次同时释放两者的失败；三条新测试在去掉对应扣留逻辑后各自失败。
