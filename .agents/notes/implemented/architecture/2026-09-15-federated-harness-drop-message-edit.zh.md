# Agent Note: 联邦 Harness 移除消息编辑

Status: implemented

[English](2026-09-15-federated-harness-drop-message-edit.md) | 中文

## 问题

`/harness edit` 会把一次 surface replacement 写进 Session sidecar，并在下一轮应用。这条队列项记录的是执行命令时抓取的绝对 surface 范围——`startSeq`、`endSeq` 与被 shadow 的 seq——且只有跑完的那一轮才会清掉它。若替换已经落盘而该轮随后失败（例如上游 Codex 流断开），队列项就会被留下，下一轮重放一个 surface 已不再持有的范围。DSH 会拒绝这次 append（`surface replace: start seq 83 not found in surface`），于是之后每一轮都以同样方式失败，该 Session 不再接受任何工作。

这个范围本来就不可能被安全重放。位置化替换会消耗它覆盖的 surface 位置并把自身事件放进那里，因此替换一旦落盘就使自己的范围失效——这是设计使然——而 `Session.append` 也明确说明会拒绝非法的位置化替换。把这种操作做成跨轮持久队列，唯一的活路是在应用前重新核对当前 surface。

## 决定

插件不再实现消息编辑。`/harness edit`、提供编辑入口的用户消息行覆盖、`src/edit.ts`、sidecar 的 `pendingEdit` 字段、projector 的 `replaceRange`，以及绑定写入时的 `clearsEdit` 选项全部移除；插件现在只做 append。

选择移除而不是给队列加保护，是因为这个功能需要的机械装置远超它带来的价值。本插件目标范围内的任何 DSH 版本都没有暴露内核编辑服务，因此整条编辑链路都活在跨轮的插件状态里，每个外部 Harness 还必须提供丢弃被替换轮次的原生手段。而它的价值撑不起这些：在发生过工具调用之后，被改写的轮次会让模型失去它已经调过的工具，所以编辑多半是在重写模型仍然需要的上下文，而直接在提示词里纠正更省事。

兼容接缝保留：当 DSH 自身的编辑服务报告有待处理编辑时，路由器仍读取 `ctx.get('messageEdit')` 并转发 `replacesTurnId`、`replacesPromptUuid` 与 `rewindToUuid`；各提供方也保留原生截断路径（Codex `thread/revert`；Claude `resumeSessionAt` 配合 `resumeDropsTurn`）。

功能存在期间写下的 sidecar 仍能加载：`pendingEdit` 被忽略而不是被拒绝，因此旧版本留下的队列项不会再让任何一轮失败，并且在该 Session 下次写入状态时自然消失。

## 后果

插件不再写任何 surface replacement，因此不再持有任何可能失效的范围。

纠正上一条消息不再是产品能力：官方用户行只渲染复制，写错的消息通过提示词纠正。原生截断现在只能由 DSH 自身的编辑触发，因此在当前版本上处于休眠状态。

只服务于该功能的两条限制已从 README 移除：surface replacement 不再需要本地上游客户端补丁来隐藏它覆盖的行；Claude 首轮无法截断的限制现在只描述 DSH 侧路径。后一条限制仍然保留在文档中，因为它所描述的提供方代码依然存在。

## 验证

`node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`、117 个 Vitest 用例与 `node scripts/build.mjs` 全部通过。`tests/runtime.spec.ts` 覆盖了插件完全交给 loop 的 DSH 路由轮次，以及在桩内核编辑服务报告待处理编辑时仍会转发两个 Claude 身份；`tests/state.spec.ts` 断言携带 `pendingEdit` 的 sidecar 仍可加载并丢弃该键。
