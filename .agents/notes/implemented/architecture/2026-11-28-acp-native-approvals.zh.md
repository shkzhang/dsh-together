# Agent Note：区分 ACP 原生权限和 DSH 审批

状态：已实现

[English](2026-11-28-acp-native-approvals.md) | 中文

ACP 客户端接收权限请求，不给原生工具执行建立文件或网络沙箱。沿用 [T3 Code 的 ACP 指南](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-acp.md#permissions-and-terminals)所述分工：执行遵循原生策略，DSH 回答权限请求。普通工作区对话不要求完整访问。适配器无法落实强制只读或无需答复的预设要求时，不接受这些预设。

Antigravity 的 Default 模式让它正常发出的权限请求仍能到达 DSH。产品声明支持时，在应用模型选项后、发送提示词前选择该模式，恢复会话同样如此。不能用产品的 Auto 实现 DSH 自动审批，因为产品自行批准的操作不会经过 DSH。其他产品在确认专用映射以前保留其原生设置。共享工具仍执行 DSH 注册表策略。
