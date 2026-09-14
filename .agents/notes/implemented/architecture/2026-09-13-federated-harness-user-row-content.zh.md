# Agent Note：在插件自己的行里呈现用户消息内容

Status: implemented

[English](2026-09-13-federated-harness-user-row-content.md) | 中文

## 问题

插件的用户行注册在 `conversation.chat.node` 的 `user` key 上，这是一个 keyed 座位，因此它渲染每一条用户消息。它把 `type === 'text'` 的块拼进气泡，其余块一律计为一个 `［N 个附件］` 文本。于是图片与文件都不出现：一条带一张 PNG 的消息在对话记录里只剩一行计数，而它持久化的 image block 与已保存字节都完好。

## 决策

行按官方 `MessageItem` 的方式渲染它接管的这条记录。文本进气泡。`image` 交给 `renderMessageImages`——`PropsRuntime` 已经通过 owner props 把它传下来，它渲染 `conversation.message.images` 座位，即官方缩略图、画廊与灯箱，单图与多附件紧凑方块的选择也与官方行一致。`file` 变成官方文件卡：`FileTypeIcon`、文件名、扩展名与 `fileSizeText`。`ContentBlockMap` 是 merge-extensible 的，因此没有任何分支认领的块（reasoning、tool-call，以及后续插件新增的类型）通过 `JsonBlock` 展示而不是被吞掉；那行把所有这类块都称作附件的计数文案也随之退休。

复制与编辑改为图标动作（`IconCopyOutline16`、`IconCheckOutline16`、`IconEditOutline16`），沿用官方消息动作的节奏——28px 命中区包住 15px 字形——文案由插件自己词典里的 `Tooltip` 与 `aria-label` 承担。行内编辑器因此只以消息文本为初值，而不是文本加计数行，`/harness edit` 收到的就是这个人真正想替换的内容。

## 影响

- `attachment.count` 退出中英两份词典；`message.extraBlock` 与 `message.truncated` 取而代之。
- 只有插件替换的那一行改变。`steering` key 仍未注册，待发送与 steering 气泡保持官方渲染。
- 图片仍通过 `uiConversation.imageUrl`（Conversation 拥有的逐会话授权缓存）解析；这一行不新增自己的读取路径，也不对 `ui-attachment` 产生运行时依赖。

## 验证

`node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit` 通过；`node node_modules/vitest/vitest.mjs run` 112 条用例通过，其中 `tests/user-message-row.spec.ts` 的三条覆盖图片与文本同条、通用文件卡的字段，以及没有分支认领的块。实际生效的是构建产物 `lib/client.js`，其 bundle 里带 `renderMessageImages`、`data-message-attachments` 与三个图标导入，且不再残留 `attachment.count`。剩下的检查是 Web 会话里的目视确认，这需要由发送消息的人自己完成。
