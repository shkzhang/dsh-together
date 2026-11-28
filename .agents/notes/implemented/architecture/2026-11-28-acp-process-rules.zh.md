# Agent Note：按 ACP 启动隔离原生规则

状态：已实现

[English](2026-11-28-acp-process-rules.md) | 中文

[Copilot 附加目录](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-custom-instructions)、[OpenCode 指令路径](https://opencode.ai/docs/instructions)和 [Cursor 本地规则插件](https://cursor.com/docs/reference/plugins)可以附加指令，不改已有规则。每轮启动进程前创建独立目录并写入当前指令，进程退出后清理。不同回合不修改或复用彼此的文件。探测模型不生成指令文件。ACP 请求不再重复发送已通过启动配置提供的指令。

若 OpenCode 的两个配置覆盖入口都已使用，保留现有配置。Antigravity 通过 `agy acp --add-dir` 注册额外指令目录，将 `AGENTS.md` 写在其中，不修改项目规则。Grok 的普通 CLI 有 `--rules`，但未验证 ACP 回合是否读取。ZCode 会话 RPC 没有追加字段，原生指令文件属于项目或用户范围。未验证启动选项时，继续使用 ACP 协商追加或回合上下文后备。
