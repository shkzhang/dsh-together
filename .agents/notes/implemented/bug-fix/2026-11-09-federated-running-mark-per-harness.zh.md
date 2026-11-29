# Agent Note: 运行指示器按当前 Harness 显示各自的标记

Status: implemented

[English](2026-11-09-federated-running-mark-per-harness.md) | 中文

## 背景

DSH 的运行行只有一条指示器：`@deepseek-ai/dsh-client-ui-chat` 的 `RunningStatus` 渲染的鲸鱼尾，动画是 60 帧 APNG 作 CSS 遮罩（`running-whale@2x.png`，28×28，每帧 50ms），`@supports (mask-mode:alpha)` + `prefers-reduced-motion:no-preference` + `forced-colors:none` 时启用，否则退回静态 SVG 描边。

它不带 slot，也不带产品身份。后果是：切到 Claude Code、Codex 或 ZCode 之后，DSH 仍然显示「深度求索」的鲸鱼，而那一轮实际是在等外部 Harness 跑命令——语义上是错的。

## 决定

在插件侧加一层装饰，不改上游（符合本仓库「适配优先于改上游」的规则）。

**识别鲸鱼，而不是识别容器。** 全应用只有这一个包引用鲸鱼资产，但用户截图里同一枚鲸鱼出现在两处：运行状态行（`[class*="runningIcon"]`，同时含动画遮罩 `runningWhaleAnimated` 和静态 SVG）与工具行左侧（同一枚鲸鱼由该行自行绘制）。因此 `findWhales` 走两条线索：

1. 运行指示器的类名 `[class*="runningWhale"]` / `[class*="runningIcon"]`；
2. 鲸鱼自身的路径数据前缀 `M8.844 13.742`——几何是不随容器变化的身份。

两者去重后合并，容器换了也照样命中。

装饰层通过输入框内的隐藏锚点定位自身的 `data-conversation-content` 祖先。观察、轮询与恢复只作用于该会话，排除嵌套会话。找不到会话锚点时保留原指示器，不回退为全页面扫描；并排面板和嵌入的团队成员因此不会互相替换或恢复标记。

**隐藏而不移除。** 运行行的子树由 DSH 自己重渲染，移除子节点会与它的 reconciliation 打架。所以把绘制鲸鱼的那些元素打上 `data-federated-run-hidden` 并置 `visibility: hidden`，标记绝对定位填满同一个 14px 盒子。工具行的裸 SVG 同样隐藏，标记用负 margin 拉回它仍占着的空间，行文字因此不位移。

关键细节：**不能把 `visibility: hidden` 打在指示器盒子上**。打在盒子上会连注入的标记一起隐藏（`visibility` 会继承给子元素），表现为「什么都不显示」。

**两处放置方式的几何是相反的，必须由层明确声明。** 首版让 CSS 从「标记的邻居是不是被隐藏的鲸鱼」去推断放置方式：盒子内用绝对定位填满，裸 SVG 后面则用负边距拉回原位。结果负边距规则在盒子内部也命中了——标记被推到盒子左侧，而盒子自身是 `overflow: hidden`，于是整枚标记被裁掉，运行行上**什么都不显示**（用户报的正是这个）。

修复：`data-federated-run-place="box" | "in-place"` 由层在创建标记时写明，CSS 只按它分派，绝不从邻居推断。新增 `tests/run-placement.spec.ts` 把「标记在盒子内」和「声明的放置方式」绑在一起断言——只断言存在性会漏掉这类不可见。

**工具行的鲸鱼改为就地重绘。** 兄弟节点方案即使在盒外也不成立：那一行是 flex，新增节点会继承 `gap`，实际测量中标记比原 SVG 偏了 6px，行文字随之移动。改为把同一张 `<svg>` 的内容替换成该 Harness 的图形：元素、位置、尺寸全部不变。切回 DSH 时从 WeakMap 里取回原始 innerHTML 还原。

**外部 Harness 复用选择器中的产品图标。** 将 SVG 放进宿主图标框时保留原始 `viewBox`。设置预览与运行标记共用动效样式；系统开启减弱动态效果时，图标保持静止。

**DSH 轮次保持原样。** 鲸鱼本来就是 DSH 自己的标记，替换它只会丢掉产品自身的动画，所以 `harness === 'dsh'` 时恢复原始鲸鱼。

## 结构

- `src/client/runMarks.ts` — 共用的产品 SVG 与 `runMarkSvg()`
- `src/client/RunMark.tsx` — 标记的包装、`RUN_MARK_ATTRIBUTE`、`isRunMarkFor()`
- `src/client/RunMark.module.css` — 尺寸、两处放置方式、三条 keyframes
- `src/client/runMarkDom.ts` — 纯 DOM 的 `findWhales` / `replaceWhale` / `reconcileWhales`，不依赖 React，因此可直接测
- `src/client/HarnessRunLayer.tsx` — 挂进 `FederatedLayers` 的 `conversation.input.left` 座位，MutationObserver + 1s 轮询；自带重入保护，因为本层自己的插入也会触发 observer

## 失效条件

鲸鱼锚点是上游内部类名与路径数据，不是公开 API。上游改名或改鲸鱼路径时，本层找不到目标——**标记不出现，运行行保持原样**，不会报错也不会打乱布局。装饰层卸载时只恢复自身会话中被隐藏的元素。

## 验证

`tests/run-layer.spec.ts` 与 `tests/run-placement.spec.ts` 覆盖两种放置方式、恢复和会话隔离。`tests/run-layer-ui.spec.ts` 覆盖所选动效应用到运行标记。
