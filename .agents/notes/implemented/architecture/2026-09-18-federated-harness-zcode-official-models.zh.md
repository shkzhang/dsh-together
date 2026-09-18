# Agent Note: Federated Harness 仅提供个人 provider 的 ZCode 模型

Status: implemented

[English](2026-09-18-federated-harness-zcode-official-models.md) | 中文
> 2026-09-19 被[套餐桥接](2026-09-19-federated-harness-zcode-plan-bridge.zh.md)取代：已认证套餐已桥接为个人 provider 行；本 note 保留为账号推送调查记录。

## 问题

在 ZCode 路由上选择官方套餐模型（如 GLM-5.3-Flash）时，每轮都以 `Provider Registry 中不存在 Provider: account:bigmodel-individual-coding-plan` 失败，而个人 provider 模型（Sub2API）正常。目录此前同时提供两类模型，选择器宣传了适配器无法服务的行。

## 调查

模型创建会用 CLI 子进程的 provider registry 校验轮次的 `modelSelection`。对真实 app-server 的七组探针变体（内置 seed 与 runtime 副本、`account:` 与 `builtin:` provider id、应答或拒绝运行时头请求、延迟、connectionKey）全部复现失败。bundle 逆向确认：

- registry 的 `providers` 由配置规则**加上账号 provider 快照**实例化，快照只能通过 `provider/updateAccountConfig` 请求到达 CLI——桌面 app 会向它拉起的每个 CLI 子进程推送。独立 app-server 子进程（我们的情形）启动时账号源为空；当存在 standalone 账号源时其处理器甚至会拒绝宿主覆盖（"Standalone Account 由本进程管理"）。
- 推送条目被裁剪为 `{builtinModelIds, access: {type, entitled}}`；access **不含凭据**——套餐 api-key 留在 CLI 自己的加密存储里（`credentials.json`，`enc:v1:` AES-256-GCM，密钥为 `ZCODE_CREDENTIAL_SECRET` 或纯本地 fallback 字符串的 sha256）。用本地 plan cache 与内置规则构建的推送被接受（`status: "received"`，providerCount 6），但 registry 仍未实例化任何东西——剩余门槛（与模板/api 接线的 resolver 合并、凭据落位）是没有可观察契约的私有内部。
- 宿主服务的子进程 registry 里 `account:` 与 `builtin:` 套餐 id 都无法解析；会话自身的可用模型列表只显示个人行。

## 决策

ZCode 目录只提供个人 provider 行。官方套餐模型被移除而非"可选但必败"：服务它们需要复制桌面 app 的账号推送（及其背后的凭据管线），那是逆向出的私有行为，一次应用更新就可能静默失效。`zcodeModelsFromEndpointRegistry` 现在只把端点注册表用于思考档位元数据，并列出个人 provider。随之移除的还有 plan-cache 与 family-selection 读取器及其门控的行。

## 后果

- DSH 选择器无法再选择 ZCode 路由的官方模型；套餐模型请用桌面 app，或经 DSH 使用个人 provider（基于 api-key）。
- 若未来产品为 headless 宿主提供受支持的账号面，可重新审视本决策；探针脚本模式与 plan-cache 形状已在本 note 与测试 fixture 中留档。
