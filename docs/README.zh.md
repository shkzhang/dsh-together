---
description: "安装一个 DSH Session 路由器，使工作可通过原生 Codex 或 Claude Code 会话继续，同时让 DSH 保持共享记录与客户端显示中心。"
kind: "package-bundle"
---

# DSH Together：使用与技术参考

[English](README.md) | 中文

![DSH Together 图标](../assets/together-color.svg)

[彩色图标](../assets/together-color.svg)用于识别插件。设置侧栏使用[单色图标](../assets/together-mono.svg)，颜色随主题变化。

## 概述

当一个 DeepSeek Harness Session 需要在 DSH、Codex、Claude Code 与 ZCode 之间切换，且不能把所有产品压平为第三方模型 API 时，安装 `dsh-together`。`/harness` 命令为下一轮选择 Harness，以及 `default` 或 `plan` 模式。Codex、Claude Code 与 ZCode 保留原生会话、设置、工具、MCP 集成、审批和提问能力，同时把 assistant 与工具活动转为标准 DSH Session 事件。连接到 DSH 的客户端因此共享同一条持久聊天时间线与交互 UI。

## 目录

- [使用此 Bundle](#use-this-bundle)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-bundle"></a>
## 使用此 Bundle

请在提供普通 Session、agent-loop、commands、subprocess 以及所需交互和客户端服务的 DSH Profile 中使用此 Bundle。加载 Bundle 只注册路由器；仅在选择外部轮次时启动 Codex 或 Claude Code。

### 安装

把本地 checkout 安装进 Profile，检查组合后的行，再启动 Profile：

```sh
dsh plugin --profile web add /absolute/path/to/dsh-together
dsh --profile web --dump-config
dsh --profile web
```

使用 `dsh plugin --profile web remove dsh-together` 移除它。包锁定 `@openai/codex@0.153.4` 与 `@anthropic-ai/claude-agent-sdk`；官方包会选择匹配的原生平台载荷。ZCode 没有独立的 CLI 分发渠道：provider 驱动的是已安装 ZCode 桌面应用内置的 `zcode.cjs` agent 核心，因此路由 ZCode 轮次需要先安装并登录该应用；provider 会探测 macOS 和 Windows 的标准安装位置；Windows 也会从卸载注册表中读取自定义安装位置。可用 `GLM_BINARY_PATH` 或 `zcode.binary` 覆盖检测结果。

### 选择 Harness 和模式

在 DSH composer 中运行以下命令之一。所选项应用于该 Session 下一次被接受的轮次，并通过工作区 sidecar 在 Host 重启后继续保留。

```text
/harness
/harness codex default
/harness claude plan
/harness zcode plan
/harness codex default gpt-5-codex
/harness claude plan claude-sonnet-4
/harness codex default gpt-6-astra high
/harness dsh default
/harness codex gpt-5-codex high
```

模式可以省略：`default` 与 `plan` 是封闭词表，直接命名模型的命令（`codex gpt-5-codex high`）会保留会话当前模式而不是重置它。模型参数使用 `@native` 可清除外部模型覆盖，恢复提供方的原生默认值。

点击输入区模型选择器里的 Harness 图标只会预览，选定模型才会切换。模型较多时，列表在菜单内部滚动。模型提供可调思考档位时显示滑块；写在模型 ID 里的预设档位仅显示，不提供滑块。鼠标悬停在圆点上会高亮并显示对应档位，不会更改选择。可点击模型直接选择，也可确认滑块值，同时选择模型和档位。外部 Harness 的选择通过 `/harness` 提交并保留当前计划模式；计划模式由输入区原有控件切换。关闭菜单或按 Escape 会丢弃未提交的预览。

「设置 → 通用」中的额度开关对所有 Harness 生效。可以在居中排列的图形预览中选择圆形扇区（默认）或进度条。短标签和图形在底栏单行显示。悬浮或聚焦会展开额度小卡片，显示剩余比例、重置日期或时刻及进度条。供应商提供了具体时刻时，悬浮在重置日期上可查看。选择器可将 Harness 放在模型列表上方并随窗口宽度均衡折行，或放在可独立滚动的左栏。左右布局在宽窗口下加宽，高度固定，窗口较矮时会缩短。两栏在底栏上方各自滚动。Harness 名称保持单行，模型名称可换行，思考强度滑块位于模型名称下方。空间足够时，弹层居中显示在按钮正上方，并始终限制在窗口内。悬浮或聚焦回复下方的模型标记可查看该回复记录的 Harness、模型和思考强度；未记录的强度不会用当前选择来推算。

鼠标移到模型行上，或用键盘聚焦该行，会立即弹出信息卡，不影响选模型。窗口宽度足够时卡片显示在选择器旁边，否则显示在上方；离开行后约 0.2 秒收起，期间可把鼠标移入卡片。从行移向卡片时，途经的其他行不会替换卡片。「设置 → 通用」可关闭模型信息卡，也可在三个图形预览中选择柱状图（默认）、条形图或列表。较矮的窗口会使用精简布局，卡片随 DSH 语言显示中文或英文。卡片展示该型号的目录简介、相对能力和相对成本。相对能力可在「综合 → 编程 → Agent → 文本」四个榜单间切换，默认选该模型有成绩的第一个榜单；点击标签或在聚焦的模型行上按 ← / → 切换，选择会被记住。两张图都只画选择器提供的模型（全部 Harness），名次仍按快照中全部可比模型计算。图中优先放入当前 Harness 模型列表里与悬停模型相邻的模型，其次是支持模型中的最高分模型（能力）或最便宜、最贵的模型（成本），再按名次就近补齐；数量随卡片宽度调整，省略号表示中间略去了支持的模型。相对成本以当前 Harness 中最便宜的有价模型为 1×，该模型始终显示。

插件自带公开模型快照，有更新的本地缓存时优先使用。开启信息卡后，打开选择器时 Host 在后台检查项目的固定 GitHub 发布资源，默认每七天最多一次。悬停不会联网，检查也不会发送模型、对话或账号信息。Host Profile 可设置 `modelInsightsRefreshHours: false` 只使用本地数据。无可比评测或原厂价格的模型不参加对应排名。能力使用同一评测中各型号的最高公开成绩，不代表当前所选思考档位；「编程」使用 Arena WebDev 榜。详见[数据来源与成本口径](model-insight-data-sources.md)。

在「设置 → 通用 → 引擎配置」拖动 Harness 卡片或模型行左侧的把手，也可以聚焦把手后按 ↑ / ↓。未自定义时，两种布局都按各 Harness 的模型目录顺序显示；已保存顺序时，新模型按目录顺序追加。ACP 优先采用原生选择器顺序，仅旧版目录提供的模型排在后面。DSH 有多个供应商提供模型时会标注供应商，包括同名或同 ID 的模型。排序不影响当前选择或默认模型。

切换到另一个外部 Harness 且未指定模型时，路由器会选择目标提供方的 `defaultModel`；没有默认值时选择其首个配置模型。`@native` 会清除当前外部模型覆盖。

重开对话时优先使用该对话保存的路由。没有保存路由时，选择器重放显式 Harness 选择；没有选择记录时，按最近一条回复恢复 Harness。只有没有路由记录的对话才使用全局记忆值。

外部模型行来自产品接口：Codex 通过 app server 的 `model/list` 读取，Claude 通过 Agent SDK 的 `supportedModels()` 读取，ZCode 为个人 provider（如 `sub2api/glm-5.3`）和可桥接的已认证套餐（如 `bigmodel-coding-plan/GLM-5.4`）提供限定模型 id。选择器和 app-server 使用同一份内置注册表中对应账号套餐的模型名单，优先用当前安装版本的运行缓存而不是随包种子；旧版注册表没有该名单时，回退到旧套餐配置。拒绝静态密钥的网关套餐仅可在 ZCode 桌面应用内使用。ZCode 按内置注册表的规则顺序解析思考强度；只覆盖请求映射、不声明档位列表的规则保留继承的档位。模型行有档位时，`/harness <harness> <mode> <model> <effort>` 可显式设置。ZCode 会把选中的行作为协议的 `modelSelection` 随轮次发送，个人 provider 的行同样生效。如果注册表可读，但没有已配置的 ZCode 模型，选择器会保留「ZCode 账号模型」，不会将刷新标为失败。登录 ZCode 或配置模型后，刷新即可查看符合条件的模型。

Antigravity 按 CLI 返回的变体分别显示 Orchestrator。只有 CLI 提供可调思考档位时才显示控件；没有档位的变体沿用原生默认设置。

只有当路由发生变化、或该产品尚无原生会话，且 Session 里确实已有值得传递的对话时，Session 才会向产品交接：全新 Session 的第一条消息与其他消息一样直接转发。之后的每一轮都作为用户自己的消息直接转发，因此产品延续自己的对话，而不必每次都重新读取交接文档。composer 中附加的图片会随该轮一起传递：Codex 收到内联图片输入，Claude Code 收到 base64 图片块。

DSH 以 fork 方式派生出的 Session 会继承父会话的对话，但没有自己的 sidecar，因此初始不带原生绑定。只有继承前缀同时包含最后一个已投影的原生条目和绑定记录的事件位置时，才能继续父会话的原生线程；更早的截断、缺少事件位置的绑定均走交接。失败和取消的回合也会记录最终投影位置，因此编辑插话不会保留已经收到被删除指令的原生线程。

Codex 和 Claude Code 在当前请求中直接接收插话。ACP Harness（Antigravity、Copilot、OpenCode、Cursor 和 Grok）会先请求取消，等当前请求结束，再在同一原生会话和 DSH 回合中发送插话。Together 在提交插话后才将它写入对话记录。如果 ACP 请求未能在时限内停止，Together 会报错结束本轮，未发送的插话仍留在 DSH 收件箱。

`/harness` 或 `/harness status` 会报告当前选择、已启用提供方、原生会话绑定、交接路径和公布的能力。计划模式在所有 Harness 间是同一个状态：计划选择——无论 DSH 还是外部产品——都会驱动 DSH 自带的计划 UI（composer 占位符、计划 chip），每个外部产品按轮次收到各自的原生计划行为（ZCode 的续接会话通过 `session/setMode` 重述模式，因此退出计划不会继续以计划运行），而原生 `/plan` 或计划评审也会同样反向移动座位与路由。DSH 自身的计划轮次仍要求 Profile 提供 plan-mode 插件。

在 **智能体引擎 → 权限与审批 → 名单** 中点击白名单标题右侧的「选择工具」。已选工具以标签显示在输入框内，可点 × 移除；手写规则在同一框内逐行编辑。选择时可按完整或部分 ID、显示名称和描述搜索 DSH 已注册工具。点击「加入」后，两种触发模式都会按完整 ID 放行该工具的审批请求，即使关闭模型审核也有效；点击「移除」可撤销规则。白名单不能覆盖沙箱拒绝、工具访问限制或会话禁止审批的规则。黑名单仍然优先。加入白名单不会把工具共享出去，也不会放行第三方 Harness 自己的同名工具。手填规则仍按文本包含关系匹配。Codex 审批没有结构化工具名时，只有桥接目录中的读取标记与标准审批请求指向同一工具，才匹配精确白名单。身份不明或要求敏感审查的请求仍走审批。 新配置和没有工具白名单字段的旧配置默认放行读取笔记、交接上下文和技能。已保存的列表（包括空列表）始终优先。适配器能确认工具和服务身份时，DSH 桥接层的对应读取也使用这些规则；只有工具短名的第三方请求不匹配。

审批和共享工具选择器会列出全局或可用智能体预设注册的工具，包括已启用的 `web_search` 和 `web_fetch`。外部 Harness 只能看到当前智能体可用的共享工具；共享不会免除审批。

### 自动审批服务故障

未设置审查模型时，自动审批优先使用 DSH 目录中的 DeepSeek-V4.1-Flash，没有时使用第一个已注册的文本模型。已有审查模型不变；在供应商下拉菜单选择**自动选择审查模型**可恢复自动。官方 DeepSeek 路由的审查请求关闭思考，不受对话思考强度影响。

权限设置面板通过显式保存设置审核器的 `onError` 策略：`ask` 触发人工审批（默认），`deny` 拒绝并向 Harness 返回服务诊断信息，`allow` 允许执行。该策略处理服务报错、超时、审核服务缺失和不可用响应；模型明确拒绝时仍然拒绝。取消始终撤回操作。审核记录保留原始错误，并发请求各自保留对应理由。经审批瀑布返回的拒绝理由会注入所属 agent 的下一步输入；外部 Harness 使用已有同轮输入转发机制接收。

### 配置 Bundle 行

Bundle 会插入 `dsh-together` 行。后续 Profile patch 可替换该行并提供部署设置：

```yaml
- id: dsh-together
  name: dsh-together
  config:
    newConversation:
      harness: dsh
      mode: default
    handoffRoot: .dsh/handoffs
    maxHistoryMessages: 200
    handoff:
      mode: auto
      summaryBudgetTokens: 8192
    modelProbeWarmup: false
    modelInsightsRefreshHours: 168
    codex:
      enabled: true
      launchMode: system
      effort: high
      models:
        - id: gpt-5-codex
          name: GPT-5 Codex
          description: Coding model exposed by the configured Codex account
      disposeGraceMs: 3000
    claude:
      enabled: true
      effort: high
      models:
        - id: claude-sonnet-4
          name: Claude Sonnet 4
          description: Coding model exposed by the configured Claude Code account
      disposeGraceMs: 3000
    zcode:
      enabled: true
      models:
        - id: GLM-5.3
          name: GLM-5.3
          description: Account-level model of the signed-in ZCode installation
      disposeGraceMs: 3000
```

Codex 默认使用安装在 DSH Host 上的可执行文件。如果桌面应用或服务没有继承终端的 PATH，请把 `codex.binaryPath` 设为可执行文件的绝对路径。Windows 系统模式要求使用 `codex.exe`，不支持 npm 生成的 `.cmd` 或 `.bat` 包装器。若需使用固定版本的兼容分发，请显式设置 `codex.launchMode: bundled`；找不到系统 CLI 时不会自动切换。

Codex App Server 漏报失败命令或其结果时，插件读取当前轮次的本地日志尾部。已有工具卡只补结果；整卡漏报时，用下一个能匹配的原生条目定位。若原位已无法确认或插入，卡片标为补录并放在最终回答前。日志不可用时保留已有记录；补录不重跑命令，也不重新请求审批。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `newConversation.harness` | `dsh` | Session 初始路由：`dsh`、`codex`、`claude` 或 `zcode` |
| `newConversation.mode` | `default` | 初始协作模式：`default` 或 `plan` |
| `defaultHarness` | — | `newConversation.harness` 的兼容别名 |
| `defaultMode` | — | `newConversation.mode` 的兼容别名 |
| `handoffRoot` | `.dsh/handoffs` | 交接文件和状态文件所属的绝对路径或工作区相对路径 |
| `maxHistoryMessages` | `200` | 一个交接文件中最多复制的既有 DSH 模型历史消息数 |
| `modelProbeTtlMs` | — | 保留此旧键以兼容宿主配置；模型目录不再按时间失效 |
| `modelProbeWarmup` | `false` | 插件加载时探测已启用的非 ACP 目录；ACP 按需探测 |
| `modelInsightsRefreshHours` | `168` | 公开模型快照的更新尝试间隔（24–720 小时）；`false` 只使用内置和缓存数据 |
| `team.maxDepth` | `3` | 配置成员的最大委派深度；根代理深度为零 |
| `team.catalogPageSize` | `16` | 每页最多返回的职务概要数 |
| `team.outputPageChars` | `16000` | 每页成员输出的最大字符数 |
| `handoff.mode` | `auto` | 交接策略：`auto`、`summary`、`notes` 或 `minimal` |
| `handoff.summaryBudgetTokens` | `8192` | 交接摘要占用的 token 预算 |
| `handoff.summaryTurnTimeoutMs` | `120000` | 源侧摘要轮的最长运行时间（毫秒） |
| `handoff.notesFreshnessMs` | `1800000` | 笔记超过该时长后不再单独承载 `auto` 交接 |
| `handoff.transcriptTailKiB` | `256` | 导出纯文本 transcript 的尾部上限（KiB） |
| `handoff.envelopeCapKiB` | `256` | 整个信封的上限；摘要与笔记按此裁剪 |
| `handoff.injectUnifiedSkill` | `false` | 是否将交接协议 Skill 物化到各 Harness 的 skills 目录 |
| `handoff.injectNotesSkill` | `true` | 是否将笔记 Skill（dsh_notes_* 用法）物化到各 Harness 的 skills 目录 |
| `codex.enabled` | `true` | subprocess 服务可用时注册 Codex |
| `codex.launchMode` | `system` | 使用 Host 已安装的 CLI；设为 `bundled` 则选用固定版本的兼容分发 |
| `codex.binaryPath` | Host `PATH` | 系统模式使用的 CLI 绝对路径，优先于 PATH 查找 |
| `codex.versionProbeTimeoutMs` | `5000` | `codex --version` 的超时，单位为毫秒；用于运行时检查及系统模式的 app-server 启动 |
| `codex.model` | 原生设置 | 可选的非空原生模型覆盖值 |
| `codex.effort` | 原生设置 | 可选的原生思考强度覆盖值 |
| `codex.models` | `[]` | Web Harness 选择器显示的模型 |
| `codex.env` | `{}` | DSH 凭据清洗后应用的显式环境覆盖项 |
| `codex.home` | 用户默认 | 托管进程使用的隔离 `CODEX_HOME`；DSH 因而拥有独立会话，不会被其他 Codex 客户端阻塞 |
| `codex.attachedOwner` | `true` | 当某个 Codex 客户端已持有会话时，通过其本机 IPC router 请该客户端执行本轮，DSH 无需第二个 writer 也能继续写入 |
| `codex.stallMs` | `60000` | app-server 在轮次中途静默多久之后，DSH 转去读取轮次记录 |
| `codex.streamAttempts` | `3` | 连续多少次记录读取失败即可判定 Codex 流已丢失，而不只是安静 |
| `codex.recoverDeadlineMs` | `600000` | 重连后的 app-server 跟随某条轮次记录的最长时间，超时即报流已丢失 |
| `codex.recoverPollMs` | `1000` | 重连期间两次轮次记录读取之间的等待 |
| `claude.enabled` | `true` | subprocess 服务可用时注册 Claude Code |
| `claude.model` | 原生设置 | 可选的非空原生模型覆盖值 |
| `claude.effort` | 原生设置 | 可选的原生思考强度覆盖值 |
| `claude.models` | `[]` | Web Harness 选择器显示的模型 |
| `claude.env` | `{}` | DSH 凭据清洗后应用的显式环境覆盖项 |
| `claude.modelOverrides` | 未设置 | 原生 Claude 模型 ID → 实际网关模型 ID，仅作用于插件启动的 Claude SDK 进程 |
| `zcode.enabled` | `true` | 在本机找到 agent 核心时注册 ZCode |
| `zcode.models` | `[]` | 端点注册表不可读时 Web Harness 选择器的回退模型行；ZCode 在账号层面选择模型 |
| `zcode.env` | `{}` | DSH 凭据清洗后应用的显式环境覆盖项 |
| `zcode.binary` | 探测 | 应用安装在别处时，内置 `zcode.cjs` 的绝对路径 |
| `zcode.home` | `~/.zcode` | ZCode 安装根目录（或 `ZCODE_HOME`），会话数据库与缓存的端点注册表都在其中 |
| `zcode.dbPath` | `~/.zcode/cli/db/db.sqlite` | ZCode 会话数据库，安装位置不同时指定 |
| `*.disposeGraceMs` | `3000` | 受管进程各终止层级之间的宽限 |
| `<ACP 供应商>.steerCancelTimeoutMs` | `10000` | 插话请求取消后，等待当前 ACP 请求结束的时限（毫秒） |

统一使用 `newConversation` 对象配置新对话默认值。如果两种形式同时提供值，对应的 `newConversation` 字段优先。

外部默认 Harness 必须启用对应提供方。Profile 必须提供 `ctx.subprocess`，外部提供方才可选择。原生身份验证、产品主目录、设置、项目指令、Skills、hooks 与用户配置的 MCP 服务器继续由产品负责。路由器不会自动挂接远程工作区 MCP 服务器，也不提供远程工具模式设置；提供方仍支持显式传入 MCP 启动信息。

### 协作设置

开启「记住最近一次选择」后，选定 Harness 和模型即更新新对话默认值，不需要发送消息。回到旧对话续聊不会改写该默认值。DSH 原生模型由宿主的模型选择器保存。

设置 → 智能体引擎以支持键盘操作的页签组织常规、团队成员、提示词、交接与工具、权限与审批。页签文字保持单行；宽度不足时可横向滚动。改动自动保存：开关与选择立即写入，文字在失焦或停止输入片刻后写入。页头显示正在保存、已保存或未同步，并在失败时提供重试。不完整的团队成员模板会保留为带标记的本地草稿，补齐后才写入。

常规页顶部的 **引擎配置** 为每个 Harness 提供独立的可展开卡片。展开后可查看可用的运行状态和模型设置。模型列表每行只显示一个名称和一个开关。

插件启动时检查已注册 Harness 的本机可执行文件或随包提供的 SDK。检测到的 Harness 默认可选。检测不会启动 Harness 或验证登录。手动保存的开关优先，设置页不能覆盖宿主 Profile 的禁用策略。即使启动时未找到运行组件，也可以在「运行状态」一行点击「检测并刷新」重新检测。找到组件后，也会刷新对话选择器共用的模型目录。此操作显示可检测到的运行来源和版本，不验证登录或能否完成对话轮次。刷新模型目录失败时保留已选模型；默认模型用于新对话，不替换已有对话的选择。

在本机宿主界面的 **智能体引擎 → 常规** 展开引擎，填写并保存 **运行组件路径**。系统模式的 Codex 和 ACP 适配器接受本机可执行文件的绝对路径（Windows 使用 `.exe`，下文所述 Cursor CLI 启动器除外）；ZCode 接受其 `zcode.cjs` 核心文件。随包运行组件或已被宿主 Profile 禁用、固定路径的引擎不显示输入框。清空并保存可恢复自动检测。保存或清除路径后须重启 DSH；**检测并刷新** 仍按当前宿主已加载的配置执行。

未保存偏好时，统一英文 DSH 环境提示词默认开启。它保留原生身份与指令，说明交接和两级笔记、等价工具优先与审批规则，并要求可点击文件链接，以及在独立文件交付时使用可用的 `present` 工具。已有的明确关闭状态、空文本和自定义指令保持不变。提示词页用页内页签切换统一与各 Harness 的编辑器，草稿在切换中保留，可独立配置各 Harness 的追加内容：统一文本在前，所选 Harness 文本在后，关闭任一项不影响另一项。修改从下一轮生效，不打断当前工作。DSH 通过系统提示词分区接收；托管 Codex 和 Claude 使用原生追加通道。

Copilot 通过 `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` 加载不带 `applyTo` 筛选的 `*.instructions.md`；OpenCode 通过未占用的 `OPENCODE_CONFIG_CONTENT` 或 `OPENCODE_CONFIG` 追加 `instructions`；Cursor 通过 `--plugin-dir` 加载本轮规则插件；Antigravity 通过 `agy acp --add-dir` 注册含 `AGENTS.md` 的附加目录。DSH 在每轮启动进程前生成独立指令文件，恢复会话也一样；进程退出后清理。探测模型不生成指令文件。工作区和家目录现有规则保持原样，原生 Harness 决定如何合并。没有独立规则入口时，ACP 在对端声明支持的情况下使用会话级 `systemPrompt` 的 `append` 模式，否则走回合上下文。Grok 的 `--rules` 尚未验证能否用于 ACP 回合；ZCode app-server 未公开会话级追加字段。两种适配器都不会编辑项目或家目录规则。Codex IPC 交接不发送配置的追加指令。

如果 Claude 兼容网关仅接受 `messages` 中的 `user` 和 `assistant` 角色，可通过 `claude.modelOverrides` 将早于 Opus 4.8 的 Claude 能力配置映射到网关的实际模型 ID，例如 `claude-opus-4-7` → `deepseek-v4.1-flash`。SDK 保留顶层系统提示及其追加内容，不改全局 Claude 设置。 选择器对已映射的模型显示实际网关模型 ID，不更改 SDK 的模型选择方式。

在 **智能体引擎 → 通用** 底部打开 **指令调试**。展开该轮首条用户消息下方的 **完整发送消息**，可查看 DSH 提交给外部 Harness 的全部文本，包括用户消息与随消息一并发送的上下文。**上下文注入** 按交付方式单独显示指令：本次追加、沿用追加、规则文件或回合上下文。附件仅记录可用的名称、MIME 类型和字节数，不复制文件。此诊断不包含厂商最终合成的系统提示词、第三方已有会话历史或工具结果。记录仅保存在本机，不进入会话日志或交接导出。开关默认关闭；关闭后停止新增记录，已有记录仍可查看。

轮次中途停止应答的 Codex app-server 会被恢复，而不是被无限等待：DSH 读取 app-server 仍然提供的线程记录，补发 Session 从未收到的事实，并在记录已结束时就地结算该轮；若连记录本身都读不到，就换一个全新的 app-server 恢复该线程并跟随记录直到结束。插件被释放时会中断并终止它仍在驱动的每一轮，因此退出 DSH 会停止已绑定的对话。恢复的线程会在下一轮开始前补齐 DSH 缺席期间发生的内容，让 Codex 记录与 DSH Session 始终是同一个故事。

### 配置团队成员

只有用户明确要求管理已保存的团队成员模板时，根会话主代理才可调用 `get_team_member_template` 或 `manage_team_member_template`。每次按准确 ID 添加、编辑或删除一个模板；编辑和删除须携带详情工具返回的版本。写入需经 DSH 审批，不会启动、修改或终止已有成员；设置页版本过期时须重新打开后再保存。

团队成员页以折叠卡片列出可复用的职务：卡片头显示 Harness 标记、职务名和它使用的模型，展开后可编辑名称、Harness、明确的模型、供主代理选择的说明、给成员的要求，以及可选的推理强度。新建或尚未补齐的成员会自动展开并标记，直到可以写入。DSH 职务使用官方模型目录及提供方对应的推理档位；Codex 和 Claude 使用各自的原生目录。目录加载失败时，模型和推理下拉框保留已保存的值及最近一次可用目录。切换提供方会清除模型和推理强度，切换模型会清除不受支持的推理强度。添加、移除和递归开关在操作时即写入；无法写入的改动会把输入值留在原处，并在页头提供重试。已保存的修改只影响新实例，不改动已有成员。

在职务卡片中设置 **最大并行数量**，同一团队内每个模板默认 1 个。启动中的、已排队的和正在运行的实例都占名额；达到上限时，在创建会话前拒绝新启动。调整上限不会停止已有实例，也不限制向已有实例发送后续消息。

`list_team_members({})` 分页列出职务概要，不包含要求。`spawn_team_member({ member, task })` 创建官方可续接子会话，返回实例的 `id`、`name`、`target` 以及配置的 `harness`/`model`。`member` 优先使用精确 id，也接受唯一的精确显示名；重名时在创建子会话前拒绝并列出候选 id。`get_team_member_output({ id, cursor, limit })` 返回有界输出和最近一轮的持久结果，仅直接父代理可读取。加载智能体团队服务时，主代理创建的实例进入官方名单，使用官方 `send_message`、`list_agents`、`wait_agent`、任务工具和完成通知。发消息时使用返回的 `target`，完成后已卸载的成员可以冷恢复。未加载智能体团队时，子会话使用官方子代理生命周期及当前可用的控制工具。`interrupt_team_member({ id })` 中断调用者直接启动且正在运行的成员，保留会话和排队消息；删除模板后仍会自动共享此工具。官方工具保持不变。职务目录非空时，成员工具及可用官方控制工具会自动以 `dsh_tool_<name>` 桥接给原生 Harness。团队工具向 DSH 注册表提供纯 JSON Schema，不在共享工具目录中暴露 Zod 元数据。

盲评时选用原生 DSH 职务，调用 `spawn_team_member({ member, task, contextMode: "task-only" })`。把匿名材料、评分标准和预期输出直接写在 `task` 里，不要依赖文件路径、附件或会话引用。该成员没有工具，也不能发起审批。模型仅收到固定的最小指令、任务文本、用户或直接父代理显式发送的文字，以及成员自己的隔离答复；不会收到父会话历史、工作区指令、共享笔记、记忆或配置提示词。这个策略随实例保存，冷恢复时继续生效。Codex、Claude 和 ZCode 在此模式下会在创建前被拒绝。不传 `contextMode` 则保持普通委派。

成员卡片的「权限模式」只作用于新启动的成员。「仅可查看」与「工作区内修改」使用对应沙箱，均不发起审批；「完全权限」解除沙箱限制，选择时需确认；「自动审批」使用工作区沙箱和现有自动审批预设。未选择模式的旧模板沿用官方委派策略，新卡片默认仅可查看。权限模式仅可由用户在设置中更改。

成员默认不能委派。开启后，仅允许通过 DSH 在 `team.maxDepth` 内委派；Codex 和 Claude 的原生委派仍禁用，避免绕过该策略。配置成员以外的普通官方子代理工具继续遵循自身策略。成员共享文件系统；要求文本不改变权限。该功能依赖官方 DSH 0.2.2 的 activation 与模型选择 API；ZCode 缺少成员级模型和委派控制，因此拒绝启动配置成员。原生成员的工具活动保存在 assistant 重放元数据中，不渲染为独立实时工具卡。参见[成员生命周期决策](../.agents/notes/implemented/architecture/2026-11-18-configured-harness-members.md)。

成员提示词区分执行 Harness 与 DSH 托管身份；实际执行应通过记录的请求和绑定核验，而不是模型自报。只读 `skill` 加载器不进入插件的通用副作用工具审批，但下游拒绝和子会话的审批策略仍然有效。

### Harness 之间的交接

会话中途切换 Harness 时，插件向该会话的交接目录写入有界的 `dsh.handoff.v2` 信封（`dsh.handoff.v2.json`）与尾部封顶的 `transcript.md` 导出。四种策略以带图形的卡片呈现在设置页（智能体引擎 → 交接与工具），决定信封携带的内容，可实时切换，Profile 的 `handoff.mode` 字段是部署默认值：

- `summary` —— 切换前，前一个 Harness 在它自己的原生会话上只收到一条简短的英文摘要提示词（绝不复制上下文），其回答成为交接摘要。目标为外部 Harness 时，摘要轮在 DSH 中投影为一张流式 `federated_handoff` 工具卡；目标为原生 DSH 时，摘要改由压缩检查点记录。
- `notes` —— 信封携带各 Harness 通过 `dsh_notes_write` MCP 工具维护的跨 Harness 笔记（64 KiB 上限，维护紧凑检查点）；新鲜笔记可独自承载交接。
- `minimal` —— 仅指针 + 最新输入；目标通过 `dsh_context_read` MCP 工具（或其自身文件工具）分页读取导出 transcript，自行取舍上下文。
- `auto` —— 笔记新鲜则用笔记，否则请前一个 Harness 摘要。

托管技能 `dsh-federated-notes` 统一定义检查点范围与整理职责。主代理把进展、证据路径和未完成事项写入会话笔记；项目笔记只收录已核验且可复用的约束和决策，不收任务流水账、临时错误或部署哈希。成员向主代理报告，避免并发重写项目笔记。读取按 16 KiB 分页，返回 `nextOffset`、完整文件的 `fileBytes`，距 64 KiB 上限只剩一页时返回 `compactRecommended`。筛选只影响分页 `bytes`，不改变 `fileBytes`；整份重写前必须读完未筛选的所有页。写入容量包含最终换行，不会自动丢弃内容。并发整份替换仍需指定单一整理者，不提供比较后交换保证。

`dsh-team-members` 说明职务发现、明确委派授权、互不重叠的任务分配、续接、结果核验与笔记职责。这些工作流技能注册到 DSH 技能目录，并按托管标记规则写入已启用的原生 Harness 技能目录。原有笔记/交接技能开关继续有效；用户自有技能文件和自定义提示词保持不变。常驻提示词只保留技能入口，不重复完整流程。

每次交接还携带 `projectNotes`：工作区项目笔记的有界 4 KiB 摘录，附带完整文件路径、`bytes` 与 `truncated`。同一工作区的项目笔记被其中所有会话共享，目标 Harness 因此直接带着工作区的长期决策开局，不必先读文件；提示词给出路径以便读取摘录之外的内容，笔记一经修改 memo 键即变化，下一次交接引用的就是新文本。

所有策略共享同一条稳定底线：源摘要失败——前一个 Harness 不可用、额度耗尽、或超过 `summaryTurnTimeoutMs` 仍未完成——信封回落到由 DSH 自身会话日志构建的确定性摘要（近期用户请求 + 最新助手回答），记录 `fellBackFrom` 与原因，目标轮照常进行。载体尺寸由 `handoff.*` 字段限定：每会话固定文件名、一份按 token 预算封顶的摘要、一份封顶的笔记文件、一份尾部封顶的 transcript。

切回 DSH 时，历史在 `summaryBudgetTokens` 以内则原样保留，不额外请求摘要。超过预算则在下游压力检查和首次原生请求之前，按实时交接方式、提示词、预算、超时和降级机制处理，不依赖既有请求头。官方压缩事务替换模型可见历史，同时保留原始日志、系统首消息和当前输入。检查点携带 transcript 路径，优先保留尚未回答的用户纠正；正文由 token meter 限制在配置预算内，官方检查点包装另计。取消或检查点被拒绝会阻止原生请求，不会改为发送超大的原历史。参见[原生交接决策](../.agents/notes/implemented/bug-fix/2026-11-13-federated-native-handoff.md)。

目标为外部 Harness 时，凡承载交接的模式都会注入联邦 MCP 服务器（`dsh_federated`）与一段简短的统一提示词：Codex 以 `developerInstructions`（`thread/start`/`thread/resume`）收到规则，Claude Code 以 preset `append` 收到，ZCode 通过原生 imported history 导入、MCP 服务器以会话隔离逐会话挂载。托管 Skill（`dsh-federated-handoff`）按托管标记策略物化到各 Harness 自己的 skills 目录——同路径的外来文件绝不覆盖，也绝不向工作区写任何说明文件。原生 DSH 检查点给出导出文件路径供自身文件工具读取，不注入外部 MCP 服务器。

### DSH 工具共享

在 DSH 中，工具调用行和自动提供的工具标签显示本地化名称与功能图标，悬停名称可查看原始工具 ID。工具行图标右下角的小链环表示外部 Harness 经 DSH 桥接调用，原生调用没有链环。独立 MCP 客户端自行决定是否显示桥接服务提供的中文标题。

共享 `render_ui` 后，新调用使用原生 GenUI 工具卡。共享 `artifact` 后，新调用按原生 `artifact` 调用记录并带上产物元数据，回答里的 `dsh-ui` 标记因此能渲染出界面。卡片数据随工具结果保存，重开会话不必重新执行工具；旧日志不会被改写。

交接与工具页以自动提供标识列出固定工具，不使用可编辑开关。当前 agent 可使用 DSH 的 `present` 时，即使关闭可选共享，`dsh_tool_present` 也会自动提供。它使用 DSH 既有交付、权限与审批链；普通代码修改无需交付卡片。其他注册工具仍需主动开启共享。远程工作区工具不会自动加入，可选目录排除 `present`，避免出现含义冲突的第二个开关。

设置 → 智能体引擎 → 交接与工具将 DSH 侧能力以 MCP 工具暴露给外部 Harness。`dsh_goal_update` 在发起调用的轮次中执行 DSH 的 `update_goal`，仍受原生目标权限约束；`pause` 暂停自动续跑，不把目标标记为完成。`dsh_open_file` 在 DSH 右侧栏打开工作区文件：工具调用回传 DSH web 宿主，会话客户端轮询取回并唤起侧栏预览。注入的交接工具（`dsh_context_read`、`dsh_notes_*`）在同一列表中标为自动提供——它们跟随所选交接模式，只能随模式切换自动启停，不能在此手动关闭。工具目录的搜索框下方提供「全选 / 取消全选」，按当前搜索结果批量开关（MCP 组按整组计算）。`dsh_notes_read` 按字节 `offset`/`limit` 分页（16 KiB 一页），并可用 `query` 过滤整个 `## ` 条目：笔记很大的 Harness 只读一页或一个主题，而不是整份文件；DSH 原生工具提供同样两个参数与同样的元数据行。

技能读取与物化使用当前智能体范围、工作区及取消信号，与展示给该会话的 DSH 技能目录一致。不可用或不允许模型调用的技能不会被绕过；目录发现失败会明确报错，不会显示为空目录。

### DSH 客户端会收到什么

对于外部轮次，路由器会把被接受的用户消息、合成的 DSH step 边界、提供方完成的 assistant 消息、工具调用和工具结果直接追加到根 DSH Session。每次追加都经过普通 Session 发布路径，因此现有 Web 与移动客户端会收到标准 Chat 和工具卡。受支持的审批与提问回调使用现有 DSH 交互服务。

展开「电脑操作」（`mcp__cua_repl__js`）的工具调用，即可在文字输出旁查看截图。旧调用的结果保留完整图片时也能预览；无法预览时显示提示，不展示 Base64。

当搜索引用没有可用的来源链接时，桌面聊天在正文中显示「来源链接不可用」，历史回复也适用。已有链接和会话记录保持原样。参见[引用显示决策](../.agents/notes/implemented/bug-fix/2026-11-20-unresolved-search-citations.md)。

Claude Code 的 `Monitor` 启动仍是一条工具调用；后续后台进度、任务集合、完成和取消以原生上下文通知记录。一次 Monitor 命令内部的轮询不是多次工具调用。原生 result 会结算已显示的回答，无需等待后台连接退出，即使结果正文与 assistant 消息重复也会收口。

Claude 子代理的权限请求仍使用同一套 DSH 审批与提问服务，但不会在父会话记录中打开工具调用。子代理的调用与结果保留在自己的侧链中；父 `Agent` 调用由它自己的结果结算。参见[子代理权限归属决策](../.agents/notes/implemented/bug-fix/2026-11-15-federated-claude-subagent-permissions.md)。

DSH 子代理树为 Claude 的 `Agent`／`Task` 调用和 Codex 编排器子代理显示只读子会话。父工具返回启动回执后，Claude 后台子代理继续显示运行中。Claude 连接有界读取子代理记录，并在收到原生终态或断线时收尾；过程不进入父会话。Codex 使用自己的线程日志。子代理仍由外部 Harness 执行，后台任务控制保持独立。参见 [Claude 后台子代理投影](../.agents/notes/implemented/bug-fix/2026-11-21-claude-background-subagent-projection.md)。

### 运行指示器显示当前 Harness

DSH 的运行行只有一条指示器：一枚鲸鱼尾，动画是 60 帧 APNG 作的 CSS 遮罩。它不带 slot，也不带产品身份，因此在 Claude Code、Codex 或 ZCode 干活时仍然显示 DSH 的鲸鱼。插件在 `conversation.input.left` 已有的装饰层里找到这枚鲸鱼——按运行指示器的类名与鲸鱼自身的路径数据两条线索识别，覆盖运行行和自行绘制同一枚鲸鱼的工具行——把原图形隐藏而不是移除（它由 DSH 自己重渲染，移除会打架），并在同一 14px 盒子里画出当前 Harness 自己的运行标记。工具行自行绘制的那一枚则就地重绘同一张 SVG：新增兄弟节点会继承该行的 flex 间距而挤动文字。

外部 Harness 复用选择器中的产品 Logo。「设置 → 通用」可预览并选择跳动、旋转或呼吸（默认）。旋转从正向停顿开始，快速转一圈后回正停顿。启用减少动态效果时，外部 Logo 保持静止。

ZCode 的菜单图标与运行标记用同一套比例：外框内缩、笔画加粗、Z 略放大。旧版把整枚 24 单位图标等比缩小，方框在 9px 徽章上几乎糊成一团，两个字形都读不出来。

路由回 DSH 时鲸鱼原样恢复：它本来就是 DSH 自己的标记。装饰层失效时（类名或路径被上游改名）只是标记不出现，运行行保持原状。

### 文件与恢复

`dsh_context_read` 读取每个外部提供方轮次开始前原子写入、保留有界尾部的 `context-transcript.md` 快照，其中包含已接受的用户输入。它在首次交接前即可使用，并随续接轮次刷新。独立的 `transcript.md` 仍保留交接信封哈希描述的快照；MCP 分页结果会注明所读文件。Codex MCP 卡片显示正文或协议错误消息，保留原生结果元数据，并继续将失败调用标红。历史联邦 MCP 卡片会在显示时解开已存储的 JSON 封装，不改写会话日志。

由外部 Harness 开始的 Session 会在首个 step 打开后、第一条用户消息之前写入受保护的系统首条消息。Projector 使用自己实际的 step 编号，不会向已有聊天记录重复添加首条消息。官方运行时升级后，可执行 `node --expose-internals scripts/check-session-replay.mjs /path/to/official/dsh` 检查持久化兼容性；对于 Desktop ASAR 运行时，使用应用的 Electron 可执行文件并设置 `ELECTRON_RUN_AS_NODE=1`。检查使用模拟提供方，在独立进程中重新加载序列化历史，不发起模型请求。

侧边栏笔记面板读的是同一批文件，分两个范围：会话笔记（本次对话）与项目笔记（工作区）。项目范围先按运行中会话的 header 解析工作区——原生与会话交接两种对话同样精确——再依次回落到该解析结果写在会话旁的 workspace 记录、交接信封，最后才回落到存有项目笔记文件的工作区目录；返回里带解析出的 `cwd` 与来源 `source`，解析不到工作区时项目范围拒绝写入，而不是写进一个无名目录。面板把每个 `## ` 条目列为一行，可搜索、展开、编辑和添加，删除需再次点击确认；带时间戳的条目按本地时间显示（文件中记录的是 UTC）。首个 `## ` 之前的文字显示为概览条目，编辑其他条目时原样保留。如果保存前笔记已被模型或其他窗口改写，面板会拒绝覆盖、重新加载并保留编辑框中的内容。面板文字跟随 DSH 语言。

默认路径是 `.dsh/handoffs/<session-id>/dsh.handoff.v2.json`、`transcript.md`、`notes.md` 与 `state.v1.json`。信封携带策略记录、有界的摘要或笔记、带内容哈希的 transcript 事实、完整当前输入、路由元数据、原生绑定与能力元数据；固定的文件集合使交接目录在任意次数交接后保持恒定体积。状态文件保留所选 Harness、模式及每个产品的一份原生绑定。写入过程使用原子操作，并在 POSIX 系统上仅允许 owner 访问。

如果提供方在原生工具启动后失败，projector 会为每个未完成工具写入错误结果并关闭合成 step，然后再传播失败。外部用户轮次完成但没有可见 assistant 文本时会被拒绝；只携带任务通知的后台续跑可以不生成另一条回答。由于原生工具可能在取消或失败前修改文件，工作区与 Git 状态继续作为权威；此 Bundle 不会回滚这些更改。

### 会话引用与历史查询

受管理的第三方路由将用户输入的原始 `@会话` 和 `@文件` 引用写入 DSH 日志，供聊天气泡与编辑重发使用。外部模型收到 `@sessionId` 与 `dsh_session_query` 查阅提示，以及文件路径与按需读取提示。引用本身不会自动附带所引会话的消息或文件内容。DSH 原生路由仍将轻量改写后的 `@sessionId` 和提示记录在用户消息中。在插件的 Cordis `config` 中设置 `lightweightSessionReferences: false` 可恢复宿主原有的会话引用行为；关闭不代表原生快照会转发给第三方 Harness。

`dsh_session_query` 始终提供给受管理的第三方 Harness，同时注册为 DSH 原生工具。它使用宿主的会话查询服务，不读交接导出的快照。`action: search` 接收 `query`，返回命中的会话 ID、可用的标题和正文片段。`role: user` 仅匹配用户直接发送的消息，`role: assistant` 仅匹配助手正文。`action: read` 接收 `sessionId`，默认从最新消息倒序读取；可把搜索结果的 `seq` 传给 `throughSeq` 从命中位置开始。把 `nextCursor` 原样传给 `cursor` 续页，保持操作和过滤条件不变，续页时不再传 `throughSeq`。长消息可能跨页，通过 `seq` 和 `offset` 定位片段。

关键词搜索限于当前会话的确切工作目录。使用精确的 `sessionId` 时，可以读取当前 DSH 实例能加载的会话，不受工作目录限制。它不返回注入到 user 角色的上下文、非文本块或工具事件。搜索用宿主索引找候选，再核验已记录正文；过滤候选后可能不足一页，有 `nextCursor` 就可继续。读取每页 JSON 最多 12 KiB，搜索每页至多八段短摘录。始终提供不改变审批策略。

-----


<a id="review-approvals"></a>

在 **智能体引擎 → 权限与审批** 中，「仅原生请求」处理 Harness 发出的权限请求，不对宿主已管控的日常 DSH 命令或编辑额外送审。配置档启用 `reviewNativeTools` 时，「主动审查」还会审查宿主已允许的有副作用原生工具。未分类的插件工具在两种模式下都须经过 DSH 审批，无论由 DSH 直接调用还是共享给外部 Harness。共享只让工具可供调用，不等于审批通过。工具前缀检查和禁网检查仍然生效。新安装默认使用原生模式；已有配置未指定触发范围时沿用主动审查。

Claude Code 的原生 Bash 调用如果带有 `dangerouslyDisableSandbox`，审批记录会保留该字段。SDK 直接请求其配置的 Messages 端点；插件保留 SDK 报告的 API 错误，不改写角色，也不会换端点重试。

当前 Harness 仍使用自己的沙箱，并决定何时请求权限。对需要审批的调用，DSH 先检查黑名单，再检查白名单。未分类的 DSH 工具只能凭精确勾选的工具名称免审，不能凭文本规则放行。两者都未命中时，选中自动审批预设的会话使用配置的审查模型。在审查模型的提供方下拉框选择「仅人工审批」，可跳过模型审核，不清除已保存的模型，也不改变黑白名单。其他预设把未命中名单的请求交给用户。设置编辑后自动保存；如果该次调用在对话中有工具卡片，审核结论显示在卡片内。

DSH 宿主启动时，如果权限预设中没有 `auto-approve`，Together 会在聊天权限菜单补上 **自动审批**。新增项使用 `sandbox: workspace-write` 和 `approval: ask`，不改默认选项，也不写入 Profile。使用时在聊天权限菜单选中它。若自定义 Profile 连这组权限策略的普通预设都没有，Together 不会自动添加，以免使用这组策略的旧会话未重新选择就进入模型审查。

如果 Profile 或其他插件已定义 `auto-approve`，Together 原样保留名称和策略。该预设使用 `approval: ask` 且已启用模型审查时，Together 可以处理送达的审批请求；使用 `approval: never` 时不会触发 Together 的模型审查。显示名相同但 ID 不同的预设也会保留，Together 不按显示名识别；要接入审查，请将实际 ID 加入 Together 条目的 `config.autoApprovePresets`。如果其他审批处理器先结算请求，Together 不会再审一遍。

在 **智能体引擎 → 权限与审批**中，可将**最多审查次数（含首次）**设为 1–5。默认 2 次，即首次请求加 1 次内部重试。每次尝试有独立超时。只有服务故障（包括返回无效决定或超时）才会重试；有效决定、取消或名单命中不会触发重试。次数耗尽后，DSH 执行已配置的失败策略。未分类的 DSH 工具不能因审核服务出错而执行：失败策略若设为放行，改为询问用户；没有审批答复时不执行。若失败策略拒绝请求，诊断会提示 Harness 将同一审批请求重试一次；如果仍失败，应向用户申请明确授权。

本地审批审计位于 DSH 主目录下的 `federated-harness/auto-approve-audit.jsonl`，记录审查路由、模型及按顺序排列的失败尝试，包括后来重试成功的情况。流错误保留适配器提供的错误码、HTTP 状态和请求 ID。缺少 HTTP 状态不能证明请求没有发出，响应流内的错误也可能不带状态。若没有可解析的决定，审计记录结束类型和输出类别（最终文本、仅推理或无内容），不记录这些响应的正文。

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节</summary>

### 联邦 Session 归属

DSH Session 是共享的持久聊天记录与客户端同步来源。Codex、Claude Code 和 ZCode 保留彼此独立的原生 Session 标识，因为各产品的上下文、设置、工具和恢复行为继续由产品自身负责。工作区与 Git 状态是文件权威。两个 sidecar 文档连接这些责任方，同时不改变已发布的 DSH Session JSONL 格式。

```text
DSH root Session
├── DSH turns and standard Session events
├── Codex native thread binding
├── Claude Code native session binding
└── ZCode native session binding
```

### 轮次路由

路由器在下游 listener 之前参与 `agent/pre-step`。切回 DSH 时，它先缩减超大的外部历史，再委托输入准入并保留下游决定。已接受的外部路由会写入交接文件、运行一个原生轮次、投影有序提供方事件、持久化返回的原生绑定，并返回 reject 决定，使 DSH 模型不会再次执行同一请求。普通 agent loop 仍负责 `turn/start` 与 `turn/end`；原生交接不创建合成模型 step。

### 产品适配器

Codex 会为每个被路由的轮次，以 stdio `app-server` 启动解析到的宿主 CLI（显式设置 `bundled` 时使用锁定的 wrapper），然后创建或恢复一个持久 thread。其 mapper 处理 assistant、reasoning、plan、command、file、MCP、dynamic tool、Web search、image 与 collaboration item。模型发现、运行轮次和重连沿用联邦插件旧版的 `initialize.clientInfo` 名称 `codex-tui`，版本取自所选 Codex：系统模式读取 `--version` 输出，bundled 模式读取包版本。系统模式的版本探测须成功才能启动。app-server 请求头由 Codex 生成；插件不设置 User-Agent，也不添加 originator 环境覆盖。App-server 握手会声明 experimental API，因为原生 plan 轮次会在 `turn/start` 中发送 `collaborationMode`。原生审批和结构化提问会使用 DSH 交互桥；不受支持的 Host 动态工具会以默认拒绝方式失败。后续用户消息会通过 `turn/steer` 进入活跃轮次；中断会在宽限期后本地结束该轮次，因此停止操作不会因为 app server 静默而一直等待。当其他 Codex 客户端已持有该会话时，提供方改为通过桌面 IPC router 请该客户端执行本轮，因为同一个 thread 只允许一个 app-server writer。

Claude 的任务生命周期事件更新 DSH 中对应的 `claude` 任务。任务列表显示名称、最新进度和结束原因，停止任务会请求 CLI 停止对应任务。进度和状态事件不会开启回合或添加「上下文注入」消息。Claude 真正发给模型的任务结果和权限请求仍走原有通道。没有 job controller 的组合不列出这些任务。交接导出排除旧版 Claude 状态记录，不改写已保存的会话。

关闭受管 Codex 连接会把尚未结束的本地轮次结算为中断，不再等待中断宽限计时器；已经收到的原生终态保留原结果。提供方释放会等待子进程退出，不会重连主动关闭的工作。运行时会以中断错误结束未完成的工具卡。这不会追溯释放当前 Host 中已经卡住的轮次。

Claude Code 使用官方 Agent SDK，并设置 `persistSession: true`、恢复保留的原生 session id，同时把 SDK 启动的每个 CLI 进程都交给 DSH subprocess 管理。每个 DSH 会话保留一个串行 SDK 连接，前台结果不会关闭提示流和控制通道。后台输出先缓冲，再通过 inbox 唤醒由新 DSH 回合接管投影、审批和取消信号；唤醒不会重复发送原生模型已收到的输入。`canUseTool` 和 MCP elicitation 获取当前接管回合，不保留旧回合的回调。`AskUserQuestion` 使用 DSH 提问并返回原生 `answers` 编码。普通提示词会等原生 idle 和上一轮 result 都到达后再进入保留的连接。切换路由、模型、权限或系统提示词，编辑、取消、释放会话及卸载插件会停止受影响连接并等待清理；未完成的工具不会被自动重放。参见 [Claude 连接生命周期决策](../.agents/notes/implemented/bug-fix/2026-11-11-federated-claude-background-lifetime.md)。

`ZCODE_APP_VERSION` 优先使用 profile 显式配置，其次使用所选应用包的版本，仅当应用包没有版本时才回退到继承值。请求头由 ZCode 核心生成。

ZCode 驱动已安装桌面应用自身运行的 `app-server --stdio` 进程：一个长驻进程服务所有会话，每轮创建或恢复原生会话、订阅其事件、并随选定的 `modelSelection` 发送提示词。轮次从产品自己的通知实时投影——assistant 文本与推理在 DSH 循环同款的逐消息 live attempt 上边写边流式输出，工具参数随模型书写流式增长，工具生命周期事件发布与产品所示相同的 DSH 工具卡（Bash、文件编辑、读取与 web 工具经 DSH 原生卡片呈现）；事件流未送达的轮次改为重放持久化的会话时间线。子代理活动会被中继进父会话事件流两次——带完整生命周期的命名空间 id，以及永不结算的裸 id 重报——调用按原生 id 尾缀匹配，重报因此无法打开一个无人应答的调用；线上投递彻底丢失 result 的调用（长时 Agent 调用已观测到）在轮末按持久化时间线记录的状态补结算。模型目录来自应用缓存的端点注册表、个人 provider 配置与套餐桥接——每个已认证套餐经桥接成为可选 provider 行，端点与 key 每轮实时读取；网关套餐（体验套餐）因端点拒绝静态 key 仍仅限桌面端。ZCode 保留自己的 skills、plugins、hooks 和 MCP 配置以及共享的登录凭据。workspace-write Session 运行产品的 `edit` 模式，常规工作区操作不询问，剩余询问——产品仍标记的高风险操作——经 DSH 审批链往返；read-only Session 保持产品的询问模式使每次写入都是 DSH 的决定，只有显式完全信任的 Session 才进入产品最宽松的模式。未答复的询问会按退避定时器重发（1 秒起、倍增到 10 秒）；每次重发都折进同一个答案，因此一次询问只呈现一次、一次授权只记录一次。

**试验性 ACP 适配器。** GitHub Copilot 使用 `copilot --acp --stdio`，OpenCode 使用 `opencode acp`，[Antigravity](https://antigravity.google/docs/cli/acp/) 使用 `agy acp`，[Cursor](https://cursor.com/docs/cli/acp) 使用 `agent acp`，[Grok CLI](https://docs.x.ai/build/cli/headless-scripting) 使用 `grok --no-auto-update agent stdio`。请先安装厂商 CLI 并完成登录。插件通过 stdio 启动已安装的二进制，不捆绑，也不代为更新。ACP 握手向本地 CLI 报告 `dsh-together` 和插件版本；CLI 自行决定向模型服务发送的 HTTP 客户端信息。每轮启动独立进程。只有 CLI 声明支持 `session/load` 或 `session/resume` 才会续接原生会话；否则报错，不创建替代会话。

启动时，DSH Together 会把检测到原生可执行文件的 ACP 适配器加入选择器。**智能体引擎 → 常规**中手动设置的开关优先。宿主若显式设置某个适配器的 `enabled: false`，该开关仍会锁定。其他适配器可配置 `binaryPath`（绝对路径；不填则搜索 `PATH`）、`model`（可选的原生模型 ID）、`models`（模型目录，默认 `[]`）、`env`（子进程环境变量覆盖）、`startupTimeoutMs`（默认 `15000`）和 `disposeGraceMs`（默认 `3000`）。Windows 上，如果宿主进程继承的 PATH 找不到运行组件，会再查当前的系统与用户 PATH。显式 `binaryPath` 或 Profile 的 `env.PATH` 优先。Windows 宿主应使用原生 Windows CLI，不使用仅在 WSL 存在的路径。Cursor 另支持 PATH 中或手填的官方 `agent.cmd` 和 `cursor-agent.cmd`；Together 直接运行官方包同目录或版本目录内的 `node.exe` 和 `index.js`，不执行脚本。其他 Windows CLI 适配器使用原生 `.exe`。

在**常规**页展开 Harness，可以查看可执行文件、检查版本并管理默认模型和可选模型。ACP 模型目录按需探测，不必先开始对话。插件启动已安装的 CLI，在临时目录建立会话，不共享工具、不发送提示词，并缓存 CLI 声明的模型。**检测并刷新**会重新查询。若 ACP 明确要求认证，请在官方 CLI 中登录或配置凭据后重新检测。版本检测通过不代表已认证。CLI 可能只提供 **Auto** 或一个模型。若 CLI 未声明模型，菜单使用配置目录或手填的默认模型 ID；两者都未配置时可选**原生默认**。

Harness 和模型开关保存后即更新插件的模型菜单，无需重载宿主。开关不会中断正在运行的轮次，也不会替换会话已经选中的模型。DSH 本身始终可用，但也可在同一个菜单中隐藏 DSH 的指定模型。这些开关是选择偏好，不是模型服务的访问权限。

OpenCode 问答表单交由 DSH 问答界面显示，包括首次选择网页搜索提供方；不显示不支持的表单或凭据请求。Copilot 通过本轮专用、带鉴权的 HTTP 连接访问与 stdio 客户端相同的 DSH MCP 服务，轮次结束时关闭连接。MCP 调用必须在已分享工具列表中，仍沿用原有 DSH 审批检查。

模型提供思考选项时，ACP 会显示档位控件。Antigravity 也可通过匹配的旧版模型变体提供档位；显式调整档位时，发送提示词前会校验 CLI 当前支持的选项。如果 CLI 只提供带预设档位的模型 ID（如 Cursor 的模型变体），菜单会显示档位，但不能单独修改。

ACP 支持可以答复权限请求的普通会话，包括默认工作区预设和 DSH 自动审批预设。不需要完整访问或开启 DSH 联网开关。CLI 的文件和网络访问由 Harness 自身的权限策略控制，DSH 不对 ACP 进程执行沙箱。DSH 设置的工具审批和联网策略仍适用于由 DSH 执行的共享工具。强制只读预设、关闭审批的预设、计划模式、旧轮编辑和配置型团队成员不受支持。图片要求产品声明支持。

Antigravity 提供原生模式选项时，插件选择原生 Default；不会用 Antigravity Auto 代替 DSH 自动审批。其他 ACP 产品保留其原生权限设置。Harness 发给插件的权限请求由 DSH 决定，批准仅对当前调用有效；未发出请求的原生工具操作不会经 DSH 审批。

每次成功获取的外部模型目录都保存在 DSH 数据目录，不会定时过期。没有缓存时，首次查询需要等待探测。重启 DSH 后，第一次打开某个 Harness 的模型面板时，先显示缓存，再在后台刷新这个 Harness 一次。面板的刷新图标和设置页的 **检测并刷新** 也会更新磁盘缓存；刷新失败时保留上一次成功的列表。

模型选择器的 **套餐额度** 区域显示原生客户端返回的额度窗口、剩余百分比、重置时间和额度点数，与 DSH 会话 token 统计和费用分开。Codex 和 Grok 复用各自的模型探测连接。Claude Code 使用官方 Agent SDK 的实验性 `/usage` 控制方法，并跳过转录扫描。Antigravity 执行内置 `/usage` 命令，Copilot 通过 CLI SDK 服务读取账户额度池。OpenCode Go 通过仅监听回环地址的独立 OpenCode CLI 服务报告 5 小时、周和月额度，需要 CLI 登录有 Go 额度的 OpenCode Console 工作区。不涵盖其他 OpenCode 供应商或 Console 支出预算。

在「设置 → 通用 → 引擎配置」中，已注册并返回套餐额度的 Harness 会在折叠行直接显示额度。这里和模型选择器共用额度开关和样式。

额度可以晚于模型列表显示，随实际目录探测刷新，不会在每次打开已缓存的标签时查询。每个 Harness 的最近一次结果保存在插件数据目录的 `native-quota.json` 中：重启后在首次探测完成前即显示上次结果（附查询时间），进行中的探测也不会拖慢选择器。探测失败仍显示额度不可用；返回明确的配置要求（例如未购买套餐）时会删除保存的结果。额度不可用不影响选模型。未显示额度时可悬浮在刷新按钮上查看原因。目录加载期间刷新图标旋转，完成前不可重复点击。Harness 栏和模型列表仍可滚动，所有主题下均不显示滚动条。Cursor 在空临时工作区运行官方 CLI，仅在原生命令出现在补全菜单后才提交 `/usage`。面板可显示套餐内总额度、Auto 和 API 的使用比例，以及不含具体时刻的重置日期。`cursor.quotaWarmupMs` 默认为 5000 毫秒，只影响后台额度查询。DSH 的账户额度未接入。

ZCode 额度优先读取桌面已启用的官方个人 GLM Coding Plan。若两个官方套餐都可用，优先使用 ZCode 选中的套餐；都未选中时，按 ZCode 配置的供应商家族选择，未配置则用智谱。选中第三方模型不改变额度来源。没有可用的官方套餐时，才从供应商设置中查找唯一匹配的智谱或 Z.AI 个人 API Key。请求只将选中的套餐 Key 发往对应厂商固定的只读接口，不提取登录令牌、不伪装客户端、不转发第三方 Key。不读取体验套餐或团队套餐额度。可以设 `zcode.codingPlanQuota: false` 关闭查询，也可以像下面这样指定专用的宿主环境变量（`DSH_…_KEY`），覆盖自动识别。国内选 `bigmodel`，国际选 `zai`，默认超时 5000 毫秒。

```yaml
zcode:
  codingPlanQuota:
    platform: bigmodel
    apiKeyEnv: DSH_GLM_CODING_PLAN_KEY
    timeoutMs: 5000
```

Antigravity 将与思考档位对应的旧别名合并到基础模型滑块，已有选择仍可使用。Cursor 使用 ACP 公布的每模型推理选项，滑块只显示 Cursor 提供的档位。

ACP 将交接上下文和用户正文按顺序作为独立提示块发送；共享指令使用上文所述的规则文件、会话追加或回合上下文。发送交接前保存新分配的原生绑定，并在 `delivery/` 下写入未确认回执；收到有效 `session/prompt` 响应才确认。未确认不代表提示未送达；同一 DSH 尝试不会自动重发，用户发起的新轮次可以创建新尝试。其他适配器仍按原有方式投递。离线协议回放不能替代登录后完整对话或各平台宿主的验收。

### 投影与进程生命周期

开启 GenUI 的可选等待设置后，联邦适配器先写入外部回答，再等待 GenUI 完成回调，然后结束 DSH 回合。

Projector 会发出标准模型历史事件与工具生命周期事件。原生 id 会转为 `codex:<native-id>`、`claude:<native-id>` 或 `zcode:<native-id>` 工具调用 id，而且每个 `tool/result` 都引用其准确的 `tool/call`。一个 step 只发布一条 assistant 消息：产品作为独立 item 报告的旁白会与同一 step 中随后的工具调用合并，这正是 DSH 自身循环产生的形态，也是其聊天界面保留的形态。Assistant 消息包含紧凑 DSH stream 记录和提供方 replay 元数据。`tool/call` 行逐字复制广播它的 `tool-call` 块的名字与参数文本——Session 格式把这两者配对，一旦拼写不同整份日志就拒绝加载——因此同一调用被产品上报两次时也只按 DSH 工具映射渲染一次，行携带这一份渲染。清理会关闭产品协议、请求受管终止、等待进程范围退出，并排空提供方句柄。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [架构决策](../.agents/notes/implemented/architecture/2026-09-10-federated-harness-runtime.md)——归属、事件投影、替代方案与扩展路径。
- [同轮引导决策](../.agents/notes/implemented/architecture/2026-09-11-federated-harness-steering.md)——每轮的 steering 接缝及其 inbox 回退。
- [共享会话决策](../.agents/notes/implemented/architecture/2026-09-11-federated-harness-shared-thread.md)——向其他 Codex 客户端已经持有的会话写入。
- [默认值与审批设置决策](../.agents/notes/implemented/architecture/2026-09-14-federated-harness-defaults-and-approval.md)——统一新对话默认值与审批设置的显式持久化。
- [流恢复决策](../.agents/notes/implemented/architecture/2026-09-14-federated-harness-stream-recovery.md)——为什么安静的 Codex 流要读它自己的轮次记录、丢失的流如何重连，以及停止 DSH 对已绑定对话做了什么。
- [移除消息编辑决策](../.agents/notes/implemented/architecture/2026-09-15-federated-harness-drop-message-edit.md)——为什么插件不再编辑消息，以及保留的 DSH 侧编辑接缝仍负责什么。
- [ZCode 适配器决策](../.agents/notes/implemented/architecture/2026-09-17-federated-harness-zcode.md)——app-server 契约、实时事件投影与权限映射。
- [ZCode 实时投影决策](../.agents/notes/implemented/architecture/2026-09-18-federated-harness-zcode-live-events.md)——以 `session/event` 通知驱动整轮、edit 模式权限映射与 DSH 工具卡呈现。
- [live attempt 生命周期决策](../.agents/notes/implemented/architecture/2026-09-18-federated-harness-live-attempt-lifecycle.md)——每条流式消息一个 live attempt、推理与工具参数通道，以及客户端折叠层为何强制这一配对。
- [ZCode 官方模型决策](../.agents/notes/implemented/architecture/2026-09-18-federated-harness-zcode-official-models.md)——目录为何只提供个人 provider 行，以及账号推送调查的发现。
- [ZCode 套餐桥接决策](../.agents/notes/implemented/architecture/2026-09-19-federated-harness-zcode-plan-bridge.md)——把已认证套餐桥接为个人 provider 行的机制、范围与边界。
- [源码入口](../src/index.ts)——配置 schema 与提供方组合。
- [运行时路由器](../src/runtime.ts)——Session 选择、交接、交互与 pre-step 拦截。
- [Projector](../src/projector.ts)——生成标准 DSH assistant 与工具事件。

-----

<a id="model-experience"></a>
## 模型体验

### 外部 Harness 请求

#### 模型看到什么

Codex、Claude Code 或 ZCode 会收到一个简短续接提示词，其中指向 `dsh.handoff.v2.json` 信封及其 transcript 导出。产品从该文档读取有界 DSH 历史与完整当前输入，再在保留的原生 Session 和当前工作区中继续。受支持时，所选模式还会使用产品原生选项。

#### Token 影响

外部产品为其原生上下文及交接内容承担 token 成本。被路由的轮次不会再向 DSH 模型发送重复请求。

#### KV Cache 影响

Bundle 会恢复产品 Session，而不是把它重建为第三方 API 对话，因此原生 cache 复用继续由产品负责。

### 外部轮次后的 DSH 续接

#### 模型看到什么

用户重新选择 DSH 后，下一次 DSH 请求会从同一个根 Session 派生历史。短历史保留已投影的外部消息；超大历史变为所配置的交接检查点，后接当前输入。完整原事件仍在日志中，检查点给出有界 transcript 导出供进一步读取。瞬时的提供方 status frame 不会成为模型上下文。

#### Token 影响

短的投影历史会像普通 Session 历史一样增加 DSH 输入。原生交接将超大历史替换为预算内的检查点正文与官方包装；当前系统上下文、工具和输入仍由原生 loop 负责。原生隐藏状态与未投影协议消息不会进入 DSH 请求。

#### KV Cache 影响

短的外部轮次会在更早的 DSH 前缀后追加历史。交接检查点会改变该前缀，因此不保证复用更早的缓存。复用仍由提供方负责。

### 配置成员

#### 模型看到什么

主代理收到职务概要和实例身份，而不是全部职务的要求。普通模式下，每个子代理收到启动时保存的要求、委派策略和任务。原生成员收到当前用户输入和共享工具清单，执行元数据随普通 assistant 记录保存。DSH 成员直接使用配置的 DSH 提供方。Claude Code 和 Codex 成员的思考档位交给原生 Harness，DSH 桥接层不按 DSH 模型设置校验它。

#### Token 影响

各成员为自身上下文承担成本。读取输出仅将所请求的页面加入父代理输入；原生成员执行不会额外触发 DSH 模型请求。

#### KV Cache 影响

原生绑定按子会话分别恢复，模型缓存行为仍由提供方负责。修改职务模板仅影响后续启动，不重写已有子会话上下文。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

以下限制描述当前受管提供方实现。

- **仅同步从 DSH 发起的轮次**——Bundle 会同步从 DSH 启动的轮次，但不会 tail 或导入在原生客户端中独立创建的轮次。
- **没有 Codex Desktop owner**——Codex 使用受管 CLI app-server；Desktop computer use 需要未来的 `attached-native-host` 提供方。
- **文本与推理在逐消息 live attempt 上流式**——每条流式消息是独立的 live attempt，各自提交到自己的 assistant 行，与客户端折叠层对原生 DSH 请求的配对一致。只在落定时报告推理的产品（Codex 摘要）仍在落定时显示推理。
- **未收尾的调用会扣住它之后的内容**——投影保证每个调用与其结果相邻，因此当更早的调用仍未拿到结果时，产品报告的叙述文本、后续调用或引导消息都会等该调用收尾后才进入对话记录。等待期间文本 delta 仍照常流式显示。
- **图片路径不是持久 attachment**——Codex image item 会保留保存路径与元数据，但不会被接纳进 DSH attachment store。
- **工具映射到原生卡片**——原生工具会映射到 DSH 自身的 `bash`、`read`、`edit`、`write`、`grep`、`glob`、`web_search` 与 `web_fetch` 卡片，Codex 的文件改动渲染为 diff 卡片。ACP 类 Harness（Antigravity、Cursor、OpenCode、GitHub Copilot、Grok）按调用的 ACP 类型、文件位置、diff 和输入字段映射，读取的文件可从卡片直接打开；输入在后续更新中才到达的调用，会在输入齐全后再显示。MCP 调用和仅产品自有的工具回退到通用卡片。
- **同轮输入需要活跃的原生轮次**——只有当产品仍接受同轮输入时，引导提示词才会进入活跃轮次；在该轮结束时抵达的消息会作为独立轮次运行。
- **共享会话的轮次由 owner 执行**——当其他 Codex 客户端持有该会话时，由该客户端执行本轮，DSH 跟随 app-server 仍可读取的轮次记录，因此这类轮次以 item 粒度到达，其审批与原生对话框仍留在该客户端。
- **卡片装饰跟随官方 DOM**——工具卡片内的审批结论与预设 chip 上的自动审批图标，是画在 DSH 已渲染出来的行里，锚点用官方发布的 `data-chat-call-id`、`data-state`、`bodyWrap` 与预设标签。官方某天改了这些锚点，只会失去装饰，其余部分（路由、审查、门控）照常工作。
- **DSH 侧编辑无法截断原生会话的首轮**——当 DSH 要改写的那个轮次本身就是该原生会话的第一轮时，Claude 没有更早的 chain entry 可以 fork，只能继续完整会话，因此该会话仍保留 DSH 已抹掉的那一轮。
- **不回滚副作用**——取消或失败不会恢复原生工具已经修改的文件或外部系统。
- **不根据原生记录修复**——cursor 会记录已观察到的流量，但不会在 Host 进程丢失后重扫原生日志。
- **锁定兼容性基线**——若要升级 Codex 0.153.4 或 Claude Agent SDK 0.3.319，需要重新验证协议与进程生命周期。
- **ZCode 工具参数随模型书写流式**——产品以 tool_input 片段流式输出每个调用的参数，并作为 live tool-call chunk 发布在与消息文本相同的帧组里；调用排期时由落定的工具卡替换。
- **ZCode 无同轮引导**——协议拒绝在轮次仍在运行时向同一会话注入第二个提示词，因此同轮消息回到 inbox 并作为独立轮次运行。
- **ZCode 兼容性跟随已安装应用**——provider 驱动的是本机已安装 ZCode 版本内置的 agent 核心；应用更新若改变协议通知、权限请求或会话数据库，需要重新验证适配器，`zcode.binary` 可固定一份副本以避免漂移。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文</summary>

本节是不具权威性的工作上下文。兼容的扩展包括：同步原生客户端记录、连接 Codex Desktop Host、带结算协调的 token delta 发布，以及生成图片的持久接纳。

</details>
