# Agent Note：审批结论落在工具卡片里

Status: implemented

[English](2026-09-13-federated-harness-tool-verdict.md) | 中文

## 问题

审查结论原本渲染成工具调用旁边独立的一行，于是一次调用和关于它的决定读起来像两条无关记录。跟随回合的人想要的是调用发生的顺序：先卡片，再结论，最后输出。有三件事挡住了这个落点。门控在调用进入 Session 日志之前就作出决定，因此它的申请既不带参数——审查器曾把用户明确要求的 `web_fetch` 判成拒绝——也不带可与卡片对应的 `callId`。公开的 client slot 里没有能在工具行展开体内部渲染内容的入口：`tool.call.toolview` 是 keyed 的，注册同一个 key 会**替换**官方卡片，想加一条结论条就得把 Bash、Web、Read 等所有官方视图重写一遍。

## 决策

**一个新增的上游子 slot（经授权的补丁）。** `tool.call.detail` 是 `tool-call` chat node 的 `single` 子 slot，渲染在官方工具行展开体的最前面——在参数与输出之上。`ToolCallTree` 用与原子视图相同的 owner currency 渲染它，并通过 React context 发布；`ToolRow` 与 Bash 卡片在那里消费，因此没有任何官方 toolview 需要新增 prop。贡献出来的 detail 计入body 内容，所以"只有一条结论"的行也能展开。改动文件都在 `packages/client/ui-tool/src/client` 下：`contract/slots.ts`、`apply.ts`、`tool/detail-context.ts`、`tool/ToolCallTree.tsx`、`tool/components/ToolRow.tsx`、`tool/toolviews/bash-sample.tsx`。

**插件填充这个 slot。** `ToolReviewDetail` 注册 `tool.call.detail`，按 `callId` 向 `/api/federated-harness/auto-approve/reviews` 取该次调用的结论（取不到再用被审动作原文兜底），渲染「自动审批」的状态、风险、审查模型与理由。运行中的调用每秒轮询一次（最多 40 次）；已结算的调用只问一次，因为结论已经落盘。审查器没看过的调用什么都不渲染，原来那条 `federated-review` 聊天行已删除。

**门控把已知信息交出去。** `tools/pre-execute` 把 `callId` 与序列化后的参数（`actionText`，有长度上限）交给同一个审查器，于是门控申请既带上了被审动作，也带上了卡片能对应的 id；`authorize` 返回审查器给出的理由，工具层把它作为拒绝理由回传给模型。

**审查器读授权证据。** 每次审查现在携带最多十二行对话（每行 400 字）与本会话最近四条已结算结论，并明确标注为"证据而非指令"。Codex 的 Guardian 用的是同一批材料——对话转录、历史审查、用户自己的授权——因为看不到用户请求的审查器分不清"朝着用户请求走的一步"和"没有任何授权的动作"。实测差异：没有证据时同一次 `web_fetch` 被判"未说明任务依据"而拒绝；有了证据，被判为"用户明确要求的、可逆的只读网络请求"并批准。

## 影响

结论出现在调用所在处、且按调用顺序排列，工具卡片不再带第二条记录。代价是：每次工具调用都会挂载一个小组件、结算后请求一次；运行中的调用会轮询；每次审查都会把一段有上限的对话摘要发给审查模型，而这段内容主模型本来也会发给同一个提供方。上游改动是增量的——一个子 slot 加一处渲染点与它的 context——因此将来官方若提供同用途的 slot，可以直接替换，不必碰插件的渲染实现。

## 验证

插件：typecheck、构建与 99 条用例通过（新增覆盖 `actionText`、门控申请携带参数与证据、`reviewEvidence` 的裁剪与窗口）。上游 `packages/client/ui-tool`：308 条用例通过，其中新增用例断言 detail 落在展开体内部。Web 实测（DSH 路由、`deepseek-v4.1-flash`、自动审批预设）：卡片内的结论条按 `审查中… gpt-5.6-luna` → `已批准 … 理由: … explicitly requested by the user …` 变化，同一次调用在加证据之前被拒、之后被批准，时间线里不再有独立的审查行。
