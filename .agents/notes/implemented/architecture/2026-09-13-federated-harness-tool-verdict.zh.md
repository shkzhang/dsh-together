# Agent Note：审批结论落在工具卡片里，且不依赖改 DSH

Status: implemented

[English](2026-09-13-federated-harness-tool-verdict.md) | 中文

## 问题

审查结论原本渲染成工具调用旁边独立的一行，于是一次调用和关于它的决定读起来像两条无关记录。官方 DSH 在工具行展开体里没有任何 slot：`tool.call.toolview` 是 keyed 的，注册同一个 key 会**替换**官方卡片，因此想加一条结论条就得把 Bash、Web、Read 等所有官方视图重写一遍。预设 chip 也一样——它的图标来自 `ui-conversation` 里按预设值（`read-only`、`workspace-write`、`danger-full-access`）写死的表，没有任何注册点，所以插件负责的预设只显示一个光秃秃的名字。

更早的版本为此改过上游：`packages/client/ui-tool` 新增 `tool.call.detail` 子 slot，`packages/client/ui-conversation` 新增 `registerPermissionGlyph` 导出。用户已把这两处回退：这个项目交付的是插件，插件必须在官方发布的 DSH 上可用，而上游改动需要每次单独授权。

## 决策

**装饰 DSH 已经渲染出来的行。** 两个 layer 挂在 composer 的 `conversation.input.left`（官方 slot，任何打开会话都会渲染）里，自身不画任何东西，而是通过官方渲染器有意发布的锚点接近这两处：

- `ToolReviewLayer` 读每个调用行上的 `data-chat-call-id`（`ui-tool` 自己的测试也依赖它）、卡片上的 `data-state`，以及由展开动作产生的 `bodyWrap` 元素；它按 tick 请求一次 `/api/federated-harness/auto-approve/reviews?sessionId=…`（一次请求拿到该会话全部审查记录），按 call id 匹配，再用 portal 把结论画进对应卡片的展开体。结论条带 `order: -1`，因此排在调用自身的输入/输出卡片之前，保持"调用 → 结论 → 结果"的发生顺序。
- `PresetGlyphLayer` 从 chip 同源的 `permissions` 投影里读出该预设的显示名，在预设菜单与 chip 触发器的对应标签前插入盾牌图标，并在切到其它预设时把它撤掉。

**轮询跟着回合，而不是跟着时钟。** 有调用在运行、或还有结论处于 `reviewing` 时按 1.5s 轮询；空闲时降到 5s。于是空闲时间线只有一次慢请求，而运行中的 gated 调用不会迟到。

**降级是"什么都不画"，而不是破坏。** 两个 layer 只改已存在的行；将来官方改了锚点，装饰会消失，插件其余部分（路由、门控、审查、回传给模型的拒绝理由）照常工作。它们从不往时间线里插自己的行。

**一个样式表一个类前缀。** 插件打包器原本用固定前缀（`dsh-federated-`）给 CSS module 类名加前缀，于是 `UserMessageRow.module.css` 与 `AutoApprovePanel.module.css` 的 `.row` 撞在一起，时间线行上的 `align-items: flex-end` 泄漏进设置面板，把所有字段挤到右侧窄列。现在前缀带上样式表自己的名字，面板恢复完整宽度单列。

## 影响

结论出现在调用所在处，预设读起来和三个内置模式一致，而两者都不需要打补丁的 DSH。代价是一处写明的耦合：装饰依赖官方客户端里 `data-chat-call-id`、`data-state`、`bodyWrap`、`itemLabel`/`triggerLabel` 与 `role="menuitem"` 继续存在；React 重渲染可能丢掉注入的节点，layer 会在下一次观察时补回。审查状态对时间线只读：它来自插件自己的 control 路由，因此重放会话显示的是那次调用的记录，而不是日志里的第二份副本。

## 验证

插件 typecheck、构建与 99 条用例通过。在官方 DSH 的检出上（唯一的上游改动是已获接受的 `codex/drop-replaced-rows` assembler 显示修复）实测：DSH 路由、`deepseek-v4.1-flash`、自动审批预设——设置面板为完整宽度单列；权限菜单里 `自动审批` 带注入的盾牌且不再有 `（Flash）`；一次 gated `web_fetch` 在它自己的卡片里产生 `审查中… gpt-5.6-luna` → `已批准 … 理由: …`，结论条是卡片展开体的第一个子元素，输入/输出卡片排在它后面。
