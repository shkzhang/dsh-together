# 外部引擎仅发送用户原话

已实现 · [English](2027-01-02-user-message-only.md) | 中文

DSH 在交给模型前会组装全部 user 角色消息，包括 OpenViking 记忆块、技能目录以及运行环境与时间提醒。Together 过去把它们全部当作外部提示词转发。新增的默认关闭的设置 `userMessageOnly` 只保留 `source.kind` 为 `user` 的消息；DSH 注入的上下文仍留在 DSH 会话日志里，不再发往外部引擎，现有完整上下文行为不变。

开启后，图片只从人类用户消息中收集，用户提示词不再追加任何内容——没有本轮模型选择提醒、轮次钩子后缀、图片路径说明或计划退出说明；该轮也不运行轮次钩子。切到一个还没见过本会话的目标时，不再生成交接摘要与信封，目标以全新原生线程只收到本轮原话。Together 的协作系统提示、共享工具、笔记机制与目标 Harness 自己的原生系统提示保持不变。该设置保存在 `~/.dsh/federated-harness/settings.json`，界面位于 设置 → 智能体引擎 → 工具与提示词 → 自定义提示词。

`tests/runtime.spec.ts` 覆盖默认转发、过滤后的轮次，以及不生成交接信封的切换；`tests/harness-settings-routes.spec.ts` 核对布尔设置的默认值与持久化；`tests/tools-and-prompts-panel.spec.ts` 检查开关。
