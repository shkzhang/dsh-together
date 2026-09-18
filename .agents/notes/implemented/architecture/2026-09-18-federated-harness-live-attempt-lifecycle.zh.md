# Agent Note: Federated Harness 的 live attempt 跟随客户端折叠层

Status: implemented

[English](2026-09-18-federated-harness-live-attempt-lifecycle.md) | 中文

## 问题

live-events 迁移之后，被路由的轮次仍然流式得不正确：更新只在工具边界出现，思考内容与 assistant 文本没有渲染成流式，转写在轮末还会重排。根因是协议不匹配，不是数据缺失——provider 当时已经在实时发出文本与推理增量。

客户端从不直接渲染 `agent/assistant-stream` 帧。会话 follow 把它们折叠（`dsh-session-controller` 的 `ClientAssistantStream`）：`start` 帧打开一个锚定到某个 `(turn, step)` 的 attempt；它的 chunk 变成瞬态 `assistant/live-chunk` 行、渲染进该 step 的 partial；**同一** step 且 seq 更靠后的 durable `assistant/message` 会被**扣住**，直到 `end` 帧点名它的 seq（`outcome: committed`）才释放；不同 step 的消息直接发布；`end` 的 seq 不在 pending 里、attempt 未关时又来 `start`、或 chunk index 不密集，都会触发 **rebaseline**——瞬态作废、视图从 durable 行重建。

而 projector **整个轮次只开一个 live attempt**：首个 delta 时 `start`，`finish()` 才 `end`。于是在任何多消息轮次里：消息 1 的落定行被永远扣住；消息 2 的增量渲染进消息 1 的气泡（attempt 的 step 被冻结）；消息 2 的落定行在旁边直接发布（文本重复）；轮末的 `end` 点名的是最后一条消息的 seq——永远不是 pending 里那条——所以每轮都以 rebaseline 收场。此外推理被当成纯 `text-delta` chunk 发出（projector 没有推理通道），产品的 `tool_input` 参数片段则被整体丢弃。

## 方案

让 projector 发出折叠层为之设计的帧序列——与原生 DSH 循环相同的形状，每条模型消息一个 attempt：

- **attempt 在其消息发布时结束。** `publishStep()` 把 live attempt 提交到它刚追加的 `assistant/message`（`liveCommittedSeq`），折叠层因此精确释放那一行；下一个流式片段开一个新 attempt，携带当时的 step。消息未落地的 attempt 在失败时以 `abandoned` 结束，客户端将其渲染为被打断的叙述。
- **在未收尾调用之后到达的片段等待自己的 step。** 原生调用还欠结果时看到的 delta 或参数片段进入队列；队列在该调用收尾、step 前进之后、withhold 排空把消息发布进该 step 之前刷出——因此 attempt 的 step 永远等于其消息落地的 step。
- **推理走推理通道流式。** `assistant-delta` 携带可选 `channel: 'reasoning'`，projector 发出 `reasoning-delta` chunk。块按首次写入顺序编号（推理、文本、然后各流式调用），与落定消息的块顺序一致。
- **工具参数随模型书写流式。** 新的 `tool-args-delta` 事件发布 `tool-call-delta` chunk——id 是 projector 的品牌化 call id，name 是 DSH 卡片名——与消息文本同帧组；调用排期时由落定的 tool-call 块替换。ZCode 从 `model.streaming` 的 `tool_input_start`/`tool_input_delta` 供给。

该改动是 provider 中立的：Codex 与 Claude 轮次走同一个 projector，多消息轮次同样不再以 rebaseline 收场。

## 决策细节

- **为何按消息而非按 step：** 折叠层把一个 attempt 与一个 durable 落定配对；一个 federated step 可以容纳叙述加多个调用，而一条流式消息恰好是一个落定。attempt id 本就编码 `(session, turn, step, revision)`，同 step 重开的 attempt 不会冲突。
- **缓冲而非重排：** 可以提前把片段算到下一个 step 的名下，但被 withhold 的消息落在哪个 step 只有队列排空时才知道；对顺序型产品（ZCode 从不在此前调用运行期间流式下一条消息）缓冲零成本，也让并行产品保持正确。
- **落定时的重复消失了：** 配对提交后，折叠层不再把后一个 step 的消息发布在仍在流式的早期 partial 旁边——两个症状（文本在边界跳现、轮末重排）同源于此。
- **Codex 推理维持原状：** 其推理 item 到达即落定，流式它需要产品并不提供的通道；`channel` 字段可选，既有 provider 不受影响。

## 备选方案

**发不带提交配对的 `end`（每条消息 abandon）：** 折叠层会丢弃每个 partial、延迟发布 durable 行——表现为闪烁，被扣住的落定也永远不释放。

**只用 durable 行驱动客户端（无 live 帧）：** 即时间线重放的做法；构造上就是落定时机，无法流式。

**让折叠层接受多消息 attempt：** 配对规则承载着原生循环的真实不变量（一个 attempt、一个落定、密集索引）；为一个插件的便利在共享 API 里放宽它们是错误的方向。

## 风险

- **折叠契约是从 API 包实现读出的。** 它在原生循环的需求下稳定，但未来折叠层的变化会在这里再次表现为 rebaseline；projector 测试钉死了帧序列（start/end 配对、密集索引、提交 seq 与追加消息一致），漂移会响亮地失败。
- **在工具参数之后又穿插文本的产品**会把块流出落定顺序之外；ZCode 的写入顺序是推理 → 文本 → 参数，首写顺序成立。若出现此类产品，块索引表需要感知消息边界。
