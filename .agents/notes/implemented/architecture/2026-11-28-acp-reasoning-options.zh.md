# Agent Note：ACP 思考档位

状态：已实现

[English](2026-11-28-acp-reasoning-options.md) | 中文

ACP 思考选项可能随模型变化。目录探测不切换模型，因为 CLI 可能把选择保留到临时会话之外。Antigravity 用匹配的旧版变体补齐非当前基础模型的档位。选择器将这些变体合并到基础模型，已有会话仍可使用旧 ID。Cursor 在客户端请求时公布带参数的模型目录，每个 `thought_level` 归属对应模型。已有的 Cursor 变体 ID 仍走原生变体模式，不单独发送思考档位。

用户显式指定档位时，先选择模型，再检查 CLI 返回的选项。不支持或被 CLI 拒绝的档位会在发送 `session/prompt` 前终止轮次。
