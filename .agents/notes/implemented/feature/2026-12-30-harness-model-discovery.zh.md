# 分开报告本轮执行配置和可用模型

已实现 · [English](2026-12-30-harness-model-discovery.md) | 中文

选择器可能已显示下一轮的配置，负责外部工具准入的 DSH 模型也不代表外部执行模型。Together 在回合开始时按会话保存执行配置，在 `turn/end` 清除。普通回合提示与 `list_harness_models` 读取同一份快照。未指定的模型或强度保留为 `null`，不拿目录默认值代替。团队成员使用自己的职务配置。

提示只携带本轮配置。目录查询只读，独立于[创建会话](2026-12-29-create-session.zh.md)。始终共享不覆盖代理的工具限制；局部注册的同名工具也不继承 Together 的审查豁免。外部引擎使用缓存目录，查询不启动 CLI。DSH 按服务商列出文本模型，仅为搜索或精确匹配当前页的结果解析详情。

`tests/harness-models.spec.ts` 覆盖筛选、服务商重名、分页和缓存失败。`tests/settings-runtime.spec.ts` 核对提示、本轮配置和工具可见性。`tests/federated-mcp-server.spec.ts` 覆盖延迟加载时的工具发现。`tests/loader-composition.spec.ts` 验证没有会话控制器时仍能注册查询工具，且未获审批的局部同名工具不能执行。
