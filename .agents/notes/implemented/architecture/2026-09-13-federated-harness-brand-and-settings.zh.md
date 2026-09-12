# Agent Note：模型保留自己的品牌，审查面板改用官方控件

Status: implemented

[English](2026-09-13-federated-harness-brand-and-settings.md) | 中文

## 问题

三个客户端缺陷有同一个成因：本该属于模型的东西被从 Harness 取。

- GLM 渲染的是已退役的 ChatGLM 标，而不是智谱自己的 logo——`icons.ts` 把 `glm` 片段指向了厂商已不再使用的 `chatglm-color.svg`。
- Claude Code 路由下每条回答都显示 Claude 标。两件事共同造成：徽标把 Harness 标压在模型标之上，于是路由的品牌盖住了 DeepSeek/GLM 的回答；而 Claude CLI 会给自己写出的消息（包括网关错误通知）标上 `model: "<synthetic>"`，映射层照抄了这个值，回答因此没有自己的模型。
- 自动审批面板用复选框当开关、用自由文本填提供方与模型，而部署本身已经知道这两者。

第四条是症状而不是缺陷：Claude Code 轮次可能几分钟没有任何输出。用 `deepseek-v4.1-flash` 在 Claude 路由上复现——推理网关返回 `503 Account selection failed: no available OpenAI accounts supporting model: deepseek-v4.1-flash (pool=0)`，CLI 对这个拒绝重试约三分钟后轮次才失败。并没有卡死；重试窗口来自 CLI，而网关的话一到达插件就已经原样抛出。

## 决策

**标是模型的标，路由用文字写在旁边。** `HarnessModelMark` 只画一个标——模型自己的家族，只有没有家族认领时才退回 Harness；`HarnessBadge` 在模型名之后打印执行路由（`GPT-5.6 Luna Codex`），并走插件词典做本地化。

**智谱自己的资产。** `chatglm-color.svg` 换成 `zhipu-color.svg`（lobe-icons 的 Zhipu 标，`#3859FF`）；`glm`、`zhipu`、`chatglm`、`bigmodel` 都指向它。

**合成消息保留本轮模型。** `productModel()` 丢弃空值与 `<synthetic>`；投影器的兜底改成"本轮被请求的模型"，而不是 `` `${harness}:native` `` 占位符。

**官方控件 + 自动发现的目录。** 面板两个开关改用官方 `Switch`；提供方与模型是下拉，选项来自设置路由新增的 `providers` 字段——宿主用 `ctx.llm.listProviders()` 与 `listModels()` 生成并缓存一分钟。目录里没有的已存值保留为独立选项，手工配置的路由不会被丢掉。

**网关拒绝时用网关的原话结束本轮。** `claudeApiFailure` 从 assistant 消息里识别 CLI 的错误通知（`API Error: 5xx` 或 `no available … accounts supporting model`），提供方据此收束本轮。它无法缩短 CLI 自身的重试（通知在重试之后才到），但保证拒绝不会变成无声等待：回复与失败行都带上模型 id 与端点。

## 影响

回答现在同时说明"哪个模型作答、哪个产品执行"，GLM 行与其他厂商一样显示智谱自己的标。审查面板与官方设置观感一致，并列出该部署实际组合出来的路由；探测失败或提供方不可达时，下拉退化为已存值。被网关拒绝的 Claude 轮次仍要等 CLI 的重试窗口，但结束时给出网关自己的解释而不是无解等待——这段时延属于模型 id 或网关账号池，而不是插件。

## 验证

插件 typecheck、构建与 102 条用例通过，含 Zhipu 资产与合成模型映射的新测试。Web 实测：权限菜单里 `自动审批` 带注入的盾牌；设置面板渲染两个滑块，提供方下拉包含 `sub2api` 与 `DeepSeek (deepseek-official)`，所选提供方发现 8 个模型；Codex 路由的回答徽标显示 `OpenAI · GPT-5.6 Luna Codex`。Claude 路由复现网关拒绝：`API Error: 503 … supporting model: deepseek-v4.1-flash (pool=0)`，在约三分钟后同时出现在回复与失败行。
