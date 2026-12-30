# 多个选择器共用自动额度检查

已实现 · [English](2026-12-30-oauth-quota-refresh.md) | 中文

底部栏和模型信息卡读取额度快照。CC Switch 切换时选择器可能尚未打开，因此新订阅者会收到正在刷新的状态，旧目录请求不能覆盖新结果。收藏夹按悬停或聚焦的模型选择引擎，不改变会话选择。

Host 统一管理计时器、各引擎计数、冷却时间与进行中的请求。外部回合由 pre-step 处理，在主对话的人工请求成功投影后计次，不依赖 DSH 完成事件。沿用 `refreshOnQuotaHover` 保存开关。[手册](../../../../docs/README.zh.md#switching-and-picker)列出触发条件和账号要求。

额度缓存不能证明当前登录方式。Codex 和 Claude Code 查询用量前检查原生账号。支持的 ACP 适配器在探测前后核对 CC Switch 的唯一直连 OAuth 配置。证据不足则跳过，迟到的响应不能覆盖手动查询的新结果或已清空的账号。

`tests/auto-quota.spec.ts` 覆盖计时、请求合并、卸载及迟到结果。各适配器测试覆盖账号核验。`tests/quota-hover-and-approval-ui.spec.ts` 与 `tests/harness-settings-ui.spec.ts` 覆盖选择器和设置。
