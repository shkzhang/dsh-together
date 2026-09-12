# Agent Note：回答按模型署名，审查设置页用官方控件

Status: implemented

[English](2026-09-13-federated-harness-model-identity.md) | 中文

## 问题

客户端里有三处读起来不对。GLM 用的是已退役的 ChatGLM 头像，而不是智谱自己的标识。Claude Code 路由下每条回答都显示 Claude 标，即使这条路由实际跑的是 DeepSeek、GLM 或 Anthropic 模型——而模型选择器显示的却是正确品牌：徽标把 Harness 标压在模型标之上，而 CLI 用 SDK 的 `<synthetic>` 标记合成消息时，整条回答甚至记不下可用模型。审查设置面板也没有跟随官方设置页的语言：两个开关是复选框，提供方与模型是本可以由宿主直接给出的自由文本输入。

## 决策

**模型是主语，路由用文字说明。** 回答徽标只画模型自己的品牌（只有模型不属于插件认识的任何家族时才退回 Harness 标），并把执行路由的产品名写在模型名旁边——`GPT-5.6 Luna Codex`、`Claude Opus 4.6 Claude Code`——不再叠第二个 logo。`HarnessModelMark` 现在只画一个标，路由名来自插件词典。

**合成消息保留本轮的模型。** CLI 给它自己写的通知打上 `model: "<synthetic>"`；映射层现在忽略该值，投影器退回"本轮被请求的模型"，因此错误通知也能显示产生它的模型，而不是空白。

**智谱自己的标识。** `chatglm-color.svg` 换成 `zhipu-color.svg`（lobe-icons 的 Zhipu 资产，品牌色 `#3859FF`），`glm`、`zhipu`、`chatglm`、`bigmodel` 都指向它；并加了测试钉住该资产，避免旧头像回归。

**审查面板改用官方控件。** 两个开关都换成官方 `Switch`（滑块而非复选框），提供方与模型改为由宿主提供数据的下拉：`GET /api/federated-harness/auto-approve` 现在返回 `providers`，来自 `ctx.llm.listProviders()` 与 `listModels(provider)`，并缓存一分钟，打开面板不会重复探测。目录里没有的已存值会保留成独立选项，手工配置的提供方或模型不会被丢掉。

**网关拒绝时用 CLI 的原话结束本轮。** `claudeApiFailure` 从 assistant 文本里读出 CLI 的错误通知（`API Error: 5xx`，或网关的 "no available … accounts supporting model"），提供方据此立即结束本轮，而不是等进程退出。同样的文本本来也会进入失败行，因此被网关拒绝的 Claude 路由现在会同时说出模型与端点，而不是看起来毫无响应。

## 影响

一条回答会同时说明"哪个模型作答、哪个产品执行"，不再用 Harness 标代替它从未服务的模型。审查面板与官方设置观感一致，下拉列出该部署实际组合出来的路由；探测失败时下拉退化为已存值，而 Claude CLI 对非 Anthropic 模型周期打印的 `unrecognized_model` 仍只是日志——能否运行由网关而不是 CLI 的目录决定。

## 验证

插件 typecheck、构建与 102 条用例通过（新增：Zhipu 资产、合成模型映射、网关失败读取）。Web 实测：设置面板显示两个滑块，提供方下拉包含 `sub2api` 与 `DeepSeek (deepseek-official)`，所选提供方发现 8 个模型；权限菜单里 `自动审批` 仍带盾牌；Codex 路由的回答徽标显示 `OpenAI · GPT-5.6 Luna Codex`；被推理网关拒绝的 Claude 路由在回复与失败行里都给出 `API Error: 503 Account selection failed: no available OpenAI accounts supporting model: deepseek-v4.1-flash`（在 CLI 自身的重试窗口之后）。
