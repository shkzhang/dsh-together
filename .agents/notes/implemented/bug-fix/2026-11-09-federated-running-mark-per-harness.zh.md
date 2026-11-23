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

**三条腿各画自己的标记。** 不能直接用 `HarnessSelector` 与答案徽章里的品牌图标：那些是菜单尺寸的身份标记，实心图形（尤其 Codex 的绳结）在 14px 下糊成一团灰块——实测确认过。因此在 `runMarks.ts` 里按各自产品的视觉语言重绘为 16 单位视图框的线稿，笔画宽度 1.1，与鲸鱼自身一致：

| Harness | 图形 | 动效 |
| --- | --- | --- |
| Claude | 星芒，12 道射线 | 缩放 + 小幅旋转呼吸（1.9s） |
| Codex | 四段弧组成的环 | 连续旋转（1.4s linear） |
| ZCode | 圆角方框内的 Z | 像编辑器光标一样明灭（1.1s） |

配色沿用各自产品的做法：Claude 保留品牌橙 `#D97757`，Codex 与 ZCode 取 `currentColor`（与原图标一致）。`prefers-reduced-motion: reduce` 下三条动画全部关闭。

ZCode 起初设计为沿对角线描出 Z，实测发现每轮开头 Z 完全不可见、只剩一个空方框，在 14px 下像是图标坏了，因此改成明灭：任何一帧都保持可读。

**DSH 轮次保持原样。** 鲸鱼本来就是 DSH 自己的标记，替换它只会丢掉产品自身的动画，所以 `harness === 'dsh'` 时恢复原始鲸鱼。

## 结构

- `src/client/runMarks.ts` — 三枚标记的 SVG 线稿与 `runMarkSvg()`
- `src/client/RunMark.tsx` — 标记的包装、`RUN_MARK_ATTRIBUTE`、`isRunMarkFor()`
- `src/client/RunMark.module.css` — 尺寸、两处放置方式、三条 keyframes
- `src/client/runMarkDom.ts` — 纯 DOM 的 `findWhales` / `replaceWhale` / `reconcileWhales`，不依赖 React，因此可直接测
- `src/client/HarnessRunLayer.tsx` — 挂进 `FederatedLayers` 的 `conversation.input.left` 座位，MutationObserver + 1s 轮询；自带重入保护，因为本层自己的插入也会触发 observer

## 失效条件

鲸鱼锚点是上游内部类名与路径数据，不是公开 API。上游改名或改鲸鱼路径时，本层找不到目标——**标记不出现，运行行保持原样**，不会报错也不会打乱布局。装饰层卸载时只恢复自身会话中被隐藏的元素。

## 验证

- `tests/run-layer.spec.ts`（8 条，jsdom）跑真实选择器与真实标记：指示器去重、盒子内替换、工具行裸 SVG 替换且行文字不变、切回 DSH 恢复、切换 Harness 时旧标记不残留、多枚鲸鱼全部替换、无关 SVG 不受影响。
- `tests/run-mark.spec.ts`（5 条）覆盖标记身份与 DSH 空标记。
- `tests/run-e2e.spec.ts` 与 `tests/run-perf.spec.ts` 覆盖两处放置的端到端替换与 reconcile 开销。
- 14px 真实尺寸渲染与动画关键帧逐帧检查，确认线稿在该尺寸下可辨、动效连贯。
- 全量 410 tests / 47 files 通过；`tsc --noEmit` 干净。
- 部署到 `~/.dsh/local-plugins/federated-harness`：只替换 `client.js`（本次为纯客户端改动），`index.js` 保持原有已修版本未动。
