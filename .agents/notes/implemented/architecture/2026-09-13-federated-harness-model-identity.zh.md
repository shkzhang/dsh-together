# Agent Note：回答按模型署名，审查设置页用官方控件

Status: implemented

[English](2026-09-13-federated-harness-model-identity.md) | 中文

## 问题

客户端里有三处读起来不对。GLM 用的是已退役的 ChatGLM 头像，而不是智谱自己的标识。Claude Code 路由下每条回答都显示 Claude 标，即使这条路由实际跑的是 DeepSeek、GLM 或 Anthropic 模型——而模型选择器显示的却是正确品牌：徽标把 Harness 标压在模型标之上，而 CLI 用 SDK 的 `<synthetic>` 标记合成消息时，整条回答甚至记不下可用模型。审查设置面板也没有跟随官方设置页的语言：两个开关是复选框，提供方与模型是本可以由宿主直接给出的自由文本输入。

## 决策

**模型是主语，路由挂在它的角标上。** 图形与选择器保持同一形状——模型自己的品牌为底，执行本轮的 Harness 作为右下角的小角标，且画在底标框内，使 16px 下模型仍然清晰可辨；回答徽标在旁边打印模型显示名。没有家族认领的模型只画 Harness 标，而不是给标再加标。模型出现在哪里都用同一条解析规则：显示名优先，其次可选 id，最后才是 Harness——Claude Code 的原生目录会把网关模型挂在 Claude 家族的别名下（id 是 `sonnet`，显示名是 `deepseek-v4.1-flash[1m]`），先看 id 会让 composer chip 打上一个从未执行过的产品的标，而旁边同一行的菜单项却是对的。

**合成消息保留本轮的模型。** CLI 给它自己写的通知打上 `model: "<synthetic>"`；映射层现在忽略该值，投影器退回"本轮被请求的模型"，因此错误通知也能显示产生它的模型，而不是空白。

**智谱自己的标识。** `chatglm-color.svg` 换成 `zhipu-color.svg`（lobe-icons 的 Zhipu 资产，品牌色 `#3859FF`），`glm`、`zhipu`、`chatglm`、`bigmodel` 都指向它；并加了测试钉住该资产，避免旧头像回归。

**审查面板改用官方控件。** 两个开关都换成官方 `Switch`（滑块而非复选框），提供方与模型改为由宿主提供数据的下拉：`GET /api/federated-harness/auto-approve` 现在返回 `providers`，来自 `ctx.llm.listProviders()` 与 `listModels(provider)`，并缓存一分钟，打开面板不会重复探测。目录里没有的已存值会保留成独立选项，手工配置的提供方或模型不会被丢掉。

**网关拒绝时用 CLI 的原话结束本轮，且只出现一次。** `claudeApiFailure` 在映射层把消息变成 assistant 行**之前**读出 CLI 的错误通知（`API Error: 5xx` 或网关的 "no available … accounts supporting model"），提供方据此收束本轮，时间线里只留失败行：既不会把通知重复成一条回复，也不会在 CLI 重试期间无声等待。

## 影响

一条回答会同时说明"哪个模型作答、哪个产品执行"，不再用 Harness 标代替它从未服务的模型。审查面板与官方设置观感一致，下拉列出该部署实际组合出来的路由；探测失败时下拉退化为已存值，而 Claude CLI 对非 Anthropic 模型周期打印的 `unrecognized_model` 仍只是日志——能否运行由网关而不是 CLI 的目录决定。

## 验证

插件 typecheck、构建与 102 条用例通过（新增：Zhipu 资产、合成模型映射、网关失败读取）。Web 实测：设置面板显示两个滑块，提供方下拉包含 `sub2api` 与 `DeepSeek (deepseek-official)`，所选提供方发现 8 个模型；权限菜单里 `自动审批` 仍带盾牌；Claude 路由下 chip 的组合标读出 `["DeepSeek","Claude"]`（鲸鱼为底、Claude 为角标）且标签为 `deepseek-v4.1-flash`；被推理网关拒绝的一轮在时间线里只有失败行（`API Error: 503 … deepseek-v4.1-flash (pool=0)`），不再有重复的正文。
