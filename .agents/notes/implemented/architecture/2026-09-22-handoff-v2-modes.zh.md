# Agent Note: Handoff v2 —— 有界三模式信封与源侧摘要

Status: implemented

[English](2026-09-22-handoff-v2-modes.md) | 中文

## 问题

v1 交接把最多 `maxHistoryMessages` 条 DSH 消息原样复制进 `dsh.handoff.v1.json`，交接成本随会话长度增长：文件可能膨胀，目标读取时间无界。v1 也只有单一策略——摘要、笔记、极简三种显式策略与"由前一个 Harness 亲自用短提示词做摘要"、"MCP 注入不向工作区写说明文件"、"不依赖前一个 Harness 的稳定保底"、"把 DSH 工具共享给外部 Harness 的设置页"都无从谈起。

## 决策

`dsh.handoff.v2.json` 用三个有界载体替换历史数组：`brief`（授权摘要或确定性摘要）、`notes`（封顶的跨 Harness 笔记文件）、指向尾部封顶 `transcript.md` 导出（带内容哈希）的指针。固定文件名使交接目录恒定体积。四种策略选择载体——`summary` 在前一个 Harness 自己的原生会话上跑一轮摘要（短英文提示词，Codex-compact 风格，不复制上下文）、`notes` 携带共享笔记、`minimal` 仅指针、`auto` 按新鲜笔记→摘要降级。目标为外部 Harness 时，摘要轮投影为单张合成 `federated_handoff` 工具卡（参数携带提示词、结果携带摘要、增量以参数片段流式呈现），与本轮共享帧修订计数器，并向目标投影器偏移步号。原生 DSH 通过[替换历史的检查点](../bug-fix/2026-11-13-federated-native-handoff.zh.md)采用相同策略，不创建合成 step 或注入外部 MCP。

所有策略共享同一条底线：载体失败（Harness 已死、额度耗尽、超过 `summaryTurnTimeoutMs`）时，信封回落到由 DSH 自身日志构建的确定性摘要，记录 `fellBackFrom` 与原因，目标轮照常进行——边界已在实测中以 1.5 秒超时验证，Claude 仍凭摘要正确作答。

注入走三条按已安装版本核实的产品缝：Codex `thread/start`/`thread/resume` 的 `developerInstructions`（0.153.4 接受该参数，但未知参数被静默忽略，探针必须验证语义而非仅验证接受）、Claude Code SDK 的 `systemPrompt: { preset: 'claude_code', append }`、以及 ZCode `session/create` 的 `isolation: 'session'` `mcpServers` 加原生 `importedHistory`（claudeCode 格式消息）——ZCode 无系统提示词缝，规则随导入的首条消息进入。联邦 MCP 服务器（`lib/federated-mcp.js`，零依赖 stdio JSON-RPC，同 dsh-remote-ssh）暴露 `dsh_context_read`（分页 transcript）、`dsh_notes_read`/`dsh_notes_write`（64 KiB 上限、重写而非追加）与共享的 `dsh_open_file`——它回传 web 路由，由会话客户端轮询取回并转成 `sidebarRight.openResource`。托管 Skill（`dsh-federated-handoff`）按托管标记策略物化到各 Harness 的 skills 目录；绝不覆盖外来文件，也绝不向工作区写入任何说明文件。

模式存于设置文档（`handoff.mode`），设置页可实时切换；Profile 的 `handoff` 块是部署默认值与全部数值上限。共享列表将交接工具标为自动提供，不设置开关——它们按设计跟随模式，因为注入正确性（提示词点名 `dsh_context_read`）与模式耦合。

## 验证

240 项单元测试（新增信封边界、摘要卡折叠、真实拉起的 MCP 服务器、Skill 标记策略、请求环等套件）。在隔离 home 树（`/private/tmp/dsh-handoff-20260922`，拷贝凭证，最小 profile 链接工作树插件）实测：DSH 用 Qwen3.8-Flash-Next、Codex 用 gpt-5.6-luna、Claude Code 用 deepseek-v4.1-flash、ZCode 用 GLM-5.3-Flash——H0→Codex（确定性摘要信封、读文件作答）、Codex→Claude（授权摘要进入卡片与信封、正确回忆）、Claude→ZCode（新鲜笔记承载、MCP 读取、正确回忆、ZCode 自己更新了笔记）、ZCode→Codex（minimal 指针、transcript 回忆）、摘要超时（错误卡+确定性回退+目标轮不受影响）、`dsh_open_file`（右侧栏打开文件）。

实测带来两处修复：已结算调用的重复 `tool-completed` 不再令轮失败（审批桥与产品流都会上报已批准的 MCP 调用）；客户端改为调用时解析 `sidebarRight`——把它放进槽位 scope 的 `inject` 会让整条 layers 挂载在该服务晚解析的构建上被静默杀死。
