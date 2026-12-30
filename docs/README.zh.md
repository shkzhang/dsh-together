---
description: "在单个 DeepSeek Harness 会话中统一调度 DSH、Codex、Claude Code、ZCode 及六大 ACP 编程智能体，共享工具生态、上下文交接、统一权限审批与跨引擎团队协作。"
kind: "package-bundle"
---

# DSH Together：完整使用与技术参考

[English](README.md) | 中文

<p>
  <img src="../assets/together-color.svg" width="56" height="56" alt="DSH Together 图标" />
</p>

**DSH Together**（npm 包名：`dsh-harness-together`）是面向 DeepSeek Harness 的多智能体协同路由插件。它将 **DSH、Codex、Claude Code、ZCode、GitHub Copilot、OpenCode、Antigravity、Cursor、Grok CLI、Kimi Code** 十大原生编程智能体聚合进同一条 DSH 会话时间线：不将第三方智能体降级成普通模型 API，而是直接驱动各产品的官方运行时，完整保留其原生订阅、会话恢复、Hooks、Skills 与 MCP，同时提供跨引擎智能交接、共享笔记、DSH 工具桥接、AI 自动审批与跨引擎团队编排。

---

## 目录

1. [安装与升级](#install)
2. [十大引擎接入准备（CLI / ACP / SDK / 桌面端）](#harness-setup)
3. [切换引擎、模型信息卡与实时套餐额度](#switching-and-picker)
4. [跨引擎上下文交接、共享笔记与会话引用](#handoff-and-notes)
5. [DSH 工具共享、统一权限与 AI 自动审批](#tools-and-approvals)
6. [跨引擎团队协作与外部子代理树映射](#team-and-subagents)
7. [Cordis Profile 配置参考](#configuration)
8. [数据目录、诊断与常见问题排查](#troubleshooting)

---

<a id="install"></a>
<a id="use-this-bundle"></a>
## 1. 安装与升级

在 **设置 → 智能体引擎** 标题旁点击 **检查更新**。注册表安装优先通过 DSH 插件管理器检查 npm，得到明确结果后不再查询 GitHub。无法通过宿主管理或查询失败时才向 GitHub 查询正式版本。检查不会自动安装或重启。GitHub 不可达时，发布说明、反馈链接和备用检查可能不可用；模型信息仍可读取内置或已缓存的快照。

更新失败时，先看失败步骤和旧版是否仍可用。若卸载旧版时 pnpm 只报告冲突数量，Together 会尝试用 Desktop 自带的 pnpm 和本地缓存，在临时目录离线检查依赖。无法确认具体包和版本时，窗口会显示日志，不提供放行按钮。请核对列表后再决定是否放行。对于离线检查的结果，Together 会在写入前再次核对，只把确认的精确版本加入当前配置的 `minimumReleaseAgeExclude`，然后重试。

完整支持的最低基线为 DSH `0.2.2-rc.5` 和 Cordis `4.1.0`。Tools 仍是可选服务：服务缺席或缺少 `tools.resolve()` 时，普通外部回合和不依赖注册表的桥接工具仍可用，但禁用注册表共享（包括 goal/job 代理）。存在但损坏的准入 API 会终止回合，绝不回退到无限制执行。已发布的 Tools `0.2.0-rc.2` 包仅验证这种受限降级，不代表整个旧宿主受支持。

### 1.1 Desktop 图形界面安装（推荐）

打开 **DeepSeek Harness Desktop → 插件 → 添加插件**，输入 `dsh-harness-together` 安装并启用。若界面提示重载客户端或重启应用，重新打开 Desktop 即可生效。

### 1.2 DSH 命令行安装

```sh
dsh plugin add dsh-harness-together
dsh plugin --profile web add dsh-harness-together
dsh plugin remove dsh-harness-together
```

### 1.3 本地安装包（仍可能需要联网解析依赖）

前往 [GitHub Releases](https://github.com/shkzhang/dsh-together/releases) 下载对应版本的 `dsh-harness-together-<version>.tgz`，执行：

```sh
dsh plugin add ./dsh-harness-together-0.1.1.tgz
```

> **从旧版 `dsh-federated-harness` 迁移**：若环境中曾安装早期内部包名 `dsh-federated-harness`，请先执行 `dsh plugin remove dsh-federated-harness` 移除旧条目，避免重复注册命令与设置面板。原有的 `~/.dsh/federated-harness` 数据目录与工作区 `.dsh/handoffs` 交接记录无需迁移，新插件可直接兼容读取。

---

<a id="harness-setup"></a>
## 2. 十大引擎接入准备（CLI / ACP / SDK / 桌面端）

加载插件本身不会在后台预启动外部进程；仅当你展开某引擎探测模型或实际发送该引擎轮次时，插件才按需调用对应运行时。

### 2.1 接入方式总览矩阵

| 引擎名称 | 引擎 ID | 接入协议 / 驱动方式 | 本机需要安装什么 | 默认调用命令 / 发现方式 | 认证与原生配置来源 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **DeepSeek Harness** | `dsh` | 宿主内置循环 | 无需额外安装 | DSH 宿主内置 | DSH 模型供应商与 Profile 设置 |
| **Codex** | `codex` | App Server (`stdio` / IPC) | 官方 `codex` CLI（支持自动准备） | `codex app-server` | `~/.codex` 登录态、MCP 与配置 |
| **Claude Code** | `claude` | 官方 Agent SDK（插件已内置） | 完成 Claude Code 登录或网关配置 | SDK 配套版、系统 CLI、Together 托管版或指定路径 | `~/.claude` 凭据、Hooks、Skills、MCP |
| **ZCode** | `zcode` | 桌面端内置 App Server (`stdio`) | **ZCode 桌面应用**（无独立 CLI） | 自动定位应用内 `zcode.cjs` | `~/.zcode` 登录态、个人供应商与套餐 |
| **GitHub Copilot** | `copilot` | ACP (`stdio`) | GitHub Copilot 官方 CLI | `copilot --acp --stdio` | Copilot CLI 登录态与本地配置 |
| **OpenCode** | `opencode` | ACP (`stdio`) | OpenCode 官方 CLI | `opencode acp` | OpenCode CLI 供应商与登录配置 |
| **Antigravity** | `antigravity` | ACP (`stdio`) | Google Antigravity 官方 CLI | `agy acp` | Antigravity CLI 登录态 |
| **Cursor** | `cursor` | ACP (`stdio`) | Cursor 官方 CLI | `agent acp`（兼容 `cursor-agent`） | Cursor CLI 账号登录态 |
| **Grok CLI** | `grok` | ACP (`stdio`) | xAI Grok 官方 CLI | `grok --no-auto-update agent stdio` | Grok CLI 账号或 API Key 配置 |
| **[Kimi Code](#kimi-code)** | `kimi` | ACP (`stdio`) | Kimi Code 官方 CLI | `kimi acp` | 在 CLI 内运行 `/login` 或配置模型 |

> **快速配置提示**：如果你尚未配置过 Claude Code、Codex、OpenCode、DeepSeek Harness 等工具的模型供应商、MCP 与 Skills，可以使用开源桌面配置工具 **[CC-Switch](https://github.com/farion1231/cc-switch)** 一键可视化管理，无需手动编辑各工具的 JSON / TOML / YAML 文件。

### 2.2 各引擎安装与平台细则

在本机 **设置 → 智能体引擎 → 常规 → 使用向导 → 快速接入** 选择一张引擎卡片。已有组件点击 **检测并刷新**；缺少时点击 **自动准备组件**，核对版本和渠道，点击 **确认安装**。Together 只在确认后下载，验证版本及协议后切换独立副本，不改系统 PATH，不覆盖已有安装。失败时原版本继续可用。若握手要求认证，请在官方应用或工具中完成配置，再点 **重新检测并启用**；重新打开面板也无需重复下载。普通检测和读取模型列表均不代表账号有权使用某个模型。Codex 和 Claude Code 也可通过 CC Switch 配置供应商。

Windows、macOS 和 Linux 按厂商提供的 x64、ARM64 构建匹配。托管安装不调用系统 npm、Node.js 或 Git；归档需要系统 tar，缺少解包工具时可按官方说明安装或指定路径。Linux 还取决于 libc；Windows 上的 Cursor 在使用时可能需要 Git for Windows，Kimi Code 需要其中的 Git Bash。ZCode 仍需桌面应用。

Codex、Claude Code、Copilot、OpenCode 和 Grok 优先从官方 npm 查询版本，网络或 HTTP 失败时改查带 npm 签名的 npmmirror 元数据。镜像可能滞后：首次安装请确认版本；若已有更高的托管版本，Together 会提示版本差异并保留当前版本。Windows 若只找到 `.cmd` 或 `.bat` 启动脚本，请指定原生 `.exe`，或选择托管版。

确认安装后，若版本来自官方 npm，Together 会试下载同一版本的文件开头，优先用较快的源。npm 和 Antigravity 安装包按 SHA-512 校验，Kimi Code 按 SHA-256 校验；服务器支持时可并行分段下载，传输中断时在本次安装内续传。服务器不支持分段时改为整包下载。Cursor 使用厂商整包。安装时可查看速度、下载量和校验状态。下载时间较长时，保持面板打开即可。Together 会继续查询本次安装的结果，不会重复发起下载。

向导的 **网络诊断** 分别检查 npm、npmmirror、GitHub、Cursor、Antigravity 和 Kimi Code。后三项检查厂商版本信息和安装包地址，不走 npm 镜像。厂商不可达时可复用已有组件或指定本地路径。下载源可达不代表账号已登录或模型可用。**高级设置** 提供自动识别、跟随系统、手动代理和直接连接。手动代理仅接受不含账号密码的 `http://主机:端口`。点击左上角的 **常规** 返回引擎列表，调整顺序、启停、运行路径和新对话记忆。

自动识别模式下，Together 的公开下载优先沿用 DSH 的代理环境；未设置时尝试读取 macOS 或 Windows 当前用户的固定 HTTPS 代理及域名例外。不会执行 PAC 脚本或自行连接 SOCKS 服务；这类网络请手动指定 HTTP 代理。此设置不替代引擎自身的网络配置，也无法影响插件首次安装前的宿主下载。

在本机的引擎设置中，打开 **运行组件 → 手动指定路径**，输入绝对路径。修改后点击 **检测并刷新**、点击 **保存路径** 或按回车，Together 都会先保存，等宿主确认后再检测新路径。保存失败时保留输入，不检测旧程序。新连接立即使用新路径，无需重启 DSH。清空路径并保存可恢复自动查找；Claude Code 请改选其他来源。若宿主配置已固定路径，请在该配置中修改。

#### DSH (`dsh`)
- 直接复用当前 DeepSeek Harness 宿主的模型、技能与工具链。
- 当新建会话或从外部引擎切回 `dsh` 时，插件会自动核验已保存的思考强度（`effort`）是否受当前选定的 DSH 原生模型支持；若不支持或为空，会自动回退到该模型声明的默认档位。

#### Codex (`codex`)
- **系统模式（默认）**：按指定路径、已启用的托管副本、宿主 `PATH` 查找。未指定搜索路径时，还检查用户的 `.local/bin` 和常见的 Codex 应用安装目录。启动前检查 `codex --version`。
- **兼容模式（`codex.launchMode: "bundled"`）**：使用单独托管的 `0.153.4`，也能复用已有的同版本兼容包。新安装不再默认下载 Codex；缺少时在设置中确认准备固定版本。
- **Windows 平台要求**：系统模式下需要使用原生 `codex.exe` 可执行文件，不支持旧式 `.cmd` / `.bat` 包装脚本（避免命令行转义损坏参数）。若 GUI 进程继承的 `PATH` 未包含新安装的 CLI，插件会自动补读 Windows 注册表中的系统与用户 `PATH`；请勿填写仅存在于 WSL 内部的路径。
- **多客户端会话共享**：若同一个 Codex 线程已被桌面端其他 Codex 客户端打开，默认（`codex.attachedOwner: true`）会通过本地 IPC 路由委托持有方执行本轮；如需与外部客户端完全隔离，可配置独立的 `codex.home` 目录（隔离后需单独登录一次）。

#### Claude Code (`claude`)
- 插件已内置 `@anthropic-ai/claude-agent-sdk`，无需额外开启 ACP 模式；只要本机已完成 Claude Code 登录或在 `~/.claude/settings.json` 配置好环境变量即可直接使用。
- **选择核心**：在本机「设置 → 智能体引擎 → 常规 → 引擎配置 → Claude Code → 运行组件」选择来源。默认使用 **SDK 配套版**，旧设置无需迁移。若平台组件未装好，点击 **使用托管版** 后再自动准备。**系统 CLI** 自动查找本机 `claude`。**手动指定路径** 需要保存可执行文件的绝对路径（Windows 使用 `.exe`）。点击「检测并刷新」查看外部 CLI 版本及模型列表。SDK 版本与核心版本分开显示。
- **独立安装或升级**：选择 **Together 托管版**，点击「自动准备组件」或「查询官方版本」并确认。插件从 npm 或经签名验证的镜像下载独立副本，验证 SHA-512、版本和 SDK 初始化握手后才启用，失败时保留原托管副本。首次安装成功前此模式不可用。宿主设置 `cliInstallTimeoutMs: false` 时只能使用已有副本。
- **生效时机**：切换或升级无需重启 DSH，新连接使用所选核心；正在执行的轮次和待续接的后台任务保留原连接。找不到所选文件时不会自动改用其他来源。若外部版本不兼容，请切回 SDK 配套版。切换 CLI 不切换账号。
- 每个 DSH 会话维护一条串行长连接（`persistSession: true`），完整支持原生 `AskUserQuestion` 交互问答、子代理与后台监控任务。
- **第三方兼容网关模型映射**：部分第三方 Anthropic 兼容网关仅接受严格的 `user` / `assistant` 消息角色，不支持 Opus 4.7+ 引入的新控制消息形态。此时可通过 `claude.modelOverrides` 将档位映射到网关实际模型 ID，使 SDK 自动适配兼容请求格式。

#### ZCode (`zcode`)
- **无需独立 CLI**：安装 **ZCode 桌面客户端**后，可登录账号或配置个人 API 供应商。个人 API 供应商不要求登录 ZCode 账号。
- **自动发现**：macOS 先查找 `/Applications` 和 `~/Applications`，再通过 Spotlight 查找且校验 ZCode 的发行方签名；Windows 查找标准路径和卸载注册表。Together 启动的是内置 `zcode.cjs` 核心，而不是桌面应用。
- **自定义应用路径**：在 **设置 → 智能体引擎 → 常规 → 引擎配置 → ZCode**，macOS 桌面端可点 **选择应用**，也可直接输入 `.app` 或 `zcode.cjs` 的完整路径。保存后，新任务使用新核心，运行中的任务仍由原核心完成。读取模型注册表不代表核心能启动。Spotlight 未索引该应用或应用未通过签名校验时，请手动指定路径。
- **模型变更**：Together 读取 ZCode 配置中的个人供应商，并从 ZCode 内置注册表补充模型信息。向已有 API 供应商添加模型后，刷新模型选择器即可。ZCode 4.0 的运行进程会重载注册表，无需重启 DSH。
- **模型与套餐发现**：自动读取桌面端已配置的个人供应商模型（`provider/model`）以及已认证的官方个人 GLM Coding Plan 套餐模型（体验套餐因静态密钥限制仍仅限原桌面端使用）。

#### 六大 ACP 引擎 (`copilot` / `opencode` / `antigravity` / `cursor` / `grok` / `kimi`)
- **运行组件**：Cursor 和 Antigravity 需要各自的官方命令行组件（`agent` / `agy`），仅安装桌面 IDE 不够。可在设置里自动准备，再按厂商要求完成外部配置。
- **自动检测与手动路径**：优先复用已有组件。Windows、macOS 还检查用户的 `.local/bin`，OpenCode 另查 `.opencode/bin`。自动准备可用时，手动路径默认折叠。
- **Windows 上的 Antigravity**：进入「管理引擎和路径 → Antigravity」，在 Desktop 中选择 `agy.exe` 或手动填写它的绝对路径，不要选桌面程序 `Antigravity.exe`。如果宿主配置已指定路径，请在配置中修改 `antigravity.binaryPath`。
- **各 ACP 引擎专属细节**：
  - **Cursor (`agent acp`)**：在 Windows 上除原生 `.exe` 外，还专门支持官方安装器生成的 `agent.cmd` 与 `cursor-agent.cmd`——插件会自动定位并直接调用安装包内的 `node.exe` 与 `index.js`，无需手工拆解脚本。
  - **GitHub Copilot (`copilot --acp --stdio`)**：每轮自动分配带随机鉴权令牌的本地回环 HTTP 端点来桥接共享的 DSH MCP 工具，轮次结束立即销毁。
  - **OpenCode (`opencode acp`)**：原生问答表单（如首次选择联网搜索供应商）会自动转换为 DSH 交互提问卡片。
  - **Antigravity (`agy acp`)**：当 CLI 提供原生权限模式选项时，插件固定选用原生 `Default` 模式，确保高风险操作交由 DSH 的审批链与「AI 自动审批」统一把关，而非绕过 DSH 直接全放行。
  - **会话续接要求**：ACP 引擎仅在 CLI 声明支持 `session/load` 或 `session/resume` 时续接历史原生会话。
  - **交接后中断**：原生回复、工具活动或有效的 prompt 响应会在整轮结束前确认上下文已接收。此后即使报错或取消，下一条消息也会续接同一会话，不重复已完成的交接。仅分配线程或回放历史不算接收确认。

<a id="kimi-code"></a>
#### Kimi Code (`kimi acp`)

1. 在「快速接入」选择 **Kimi Code**，点击「检测并刷新」。Together 会检查 `PATH` 和用户目录下的 `.kimi-code/bin`，也可以手动指定 `kimi` 或 `kimi.exe` 的绝对路径。Windows 需要 [Git for Windows](https://github.com/MoonshotAI/kimi-code#install) 提供 Git Bash。如果启动 Desktop 后才安装 Git，Together 会从 Windows 保存的系统和用户 `Path` 查找 Git，仅为 Kimi 子进程补入包含 `git.exe` 且能找到配套 `bin/bash.exe` 的 Git 目录。若 Profile 设置了 `kimi.env.PATH`，请自行在其中包含 Git 的 `cmd` 或 `bin` 目录。
2. 尚未安装时可选择「自动准备组件」。Together 从 Kimi 官方下载源获取 macOS、Windows 或 Linux（glibc）的 x64 / ARM64 可执行文件，按版本清单校验 SHA-256，不运行安装脚本。
3. 在终端启动检测到的 `kimi`，输入 `/login` 登录或配置自己的模型，再回到 Together 刷新。通过聊天框的模型选择器或 `/harness kimi` 切换引擎。

每个模型按自己的能力显示思考强度，无需先切换模型。拖动滑杆可同时选定模型和档位（如低、高、最高，或关闭、开启）。只支持固定思考的模型显示「始终思考」，没有滑杆。悬停可查看 CLI 提供的上下文容量、输入能力和模型 ID。若 CLI 不支持 `kimi provider list --json`，选择器只能显示 ACP 返回的信息，通常只有当前模型带思考选项。

切换到 Kimi 时，Together 交接当前会话的上下文。切回时优先用 `session/resume` 续接原生线程，避免重复回放。Kimi 的提问表单和单次授权请求显示在 DSH 中。请选择交互审批或自动审批；Together 要求 Kimi 使用原生 `Default` 模式，不用 `Auto` 或 `YOLO` 代替 DSH 审批。DSH 只能审查 Kimi 发来的请求，不能把原生工具限制在 DSH 的文件或网络沙箱内，因此不支持只读、禁止询问或规划模式。

---

<a id="switching-and-picker"></a>
## 3. 切换引擎、模型信息卡与实时套餐额度

### 3.1 统一模型选择器与外观定制

点击聊天输入框右下角的模型选择器，即可在同一面板内完成：
- **切换智能体引擎与模型**：左侧（或顶部）栏列出已启用引擎，右侧展示对应模型目录；首次打开某外部引擎时先秒开本地磁盘缓存，并在后台静默刷新一次最新目录。
- **调节思考强度（Effort）**：支持按模型实际公布的能力档位（如 `low` / `medium` / `high` / `xhigh` / `max`）点选滑块。
- **个性化显示设置**（位于 **设置 → 智能体引擎 → 常规**）：
  - **引擎管理与排序**：一键启停任意引擎、拖拽调整显示顺序，也可隐藏单个不常用的模型（包括隐藏部分 DSH 模型）。
  - **选择器布局**：支持「Harness 在左（双栏）」与「Harness 在上（紧凑标签）」两种布局。
  - **工作中 Logo 动效**：轮次执行期间，状态栏展示当前活跃引擎专属图标与流光计时，可选**跳动（Bounce）**、**旋转（Spin）**、**呼吸（Breathe）**或静态样式。

**助手能看到什么？** 普通回合开始时，Together 会告诉助手本轮选择的引擎、模式、模型 ID 和思考强度，使用原生 DSH 时还会提供已知的服务商。模型或强度为 `null` 表示由引擎决定。这里显示的是本轮配置，不能据此断定服务商最终执行了哪个模型。

只读工具 `list_harness_models`（外部引擎获准使用时为 `dt_list_harness_models`）不传参数即可查看本轮配置和已启用的引擎 ID。传入 `harness` 可列出模型；再传 `model` 精确匹配 ID，或用 `query` 按名称或 ID 搜索，查看已知的思考档位和上下文上限。原生 `dsh` 下可用 `provider` 区分同名模型。翻页时保留筛选条件，把 `nextCursor` 作为 `cursor` 传回。外部模型目录来自缓存；若无缓存，请在 Together 设置中刷新目录。

### 3.2 `/harness` 斜杠命令参考

用 `/harness` 查看当前绑定、模式、模型与可用列表。可以直接在输入框切换这些选项，也可用 `@native` 让外部引擎自行决定模型或思考强度。

```text
/harness
/harness <id> [default|plan] [model=<id>|@native] [effort=<level>|@native]
/harness mode <default|plan>
/harness model <id|@native>
/harness effort <level|@native>
```

- **可用引擎 `<id>`**：`dsh`、`codex`、`claude`、`zcode`、`copilot`、`opencode`、`antigravity`、`cursor`、`grok`、`kimi`。
- **模式支持范围**：`default` 适用于全部 10 个引擎；`plan`（只读规划模式）支持 `dsh`、`codex`、`claude` 与 `zcode`（ACP 引擎当前仅支持 `default` 模式）。扩展可用 `togetherHost.supportsWorkerPlan(id)` 查询适配器能力。`selectWorkerSession` 会在切换前拒绝不支持的 Plan 请求，不会转为普通执行。原生 DSH 还需要会话加载计划模式服务。

### 3.3 侧边模型信息卡（Model Information Cards）

在模型选择器中将鼠标悬停（或键盘上下键聚焦）到任意模型上，面板侧边（窄窗口自动切至上方）会弹出**模型信息卡**：

- **核心规格**：显示模型发行方、最大上下文窗口、最大输出长度与中文/英文功能定位简介。
- **四维相对能力榜单**：内置 **综合**（Epoch Capabilities Index）、**编程**（Arena WebDev）、**Agent**（Arena Agent）与 **文本**（Arena Text 风格控制榜）四个标签页，可点击标签或按键盘 `←` / `→` 实时切换，同屏对比各引擎可选模型的公开基准得分与全榜名次。
- **引擎内相对成本**：按官方公开的每百万 Token 基础目录单价（80% 输入 + 20% 输出加权），以**当前所选引擎中最便宜的有价模型为 `1×` 基准**计算倍数，直观衡量同引擎内不同模型的消耗梯度。
- **展示与更新控制**：可在「设置 → 常规」开关模型信息卡，并在**纵向柱状图 / 横向条形图 / 紧凑列表**三种可视化样式间切换。快照默认每 `168` 小时后台静默检查更新一次；设为 `modelInsightsRefreshHours: false` 时仅使用插件离线内置快照。详细计算口径与数据源许可参见 [model-insight-data-sources.md](model-insight-data-sources.md)。

### 3.4 实时套餐额度与悬停明细（Plan Quotas）

选择器和「设置 → 常规 → 引擎配置」折叠行显示外部引擎返回的**订阅套餐额度**，与 DSH 会话 Token 统计分开。通过 CC Switch 切换账号后，若模型目录还在刷新，打开选择器时刷新图标会继续旋转。

- **双样式与悬停浮层**：支持**扇形环（Ring）**与**进度条（Bar）**。悬停在额度文字或图形上，可查看各时间窗口（如 `5h`、`7d`、月度）和模型池（如 Gemini 与 Claude）的剩余百分比和准确重置时间。右侧空白不会触发浮层。
- **额度显示位置**：在外观设置中选择「模型选择器底部」（默认）或「模型信息卡」。关闭信息卡时，额度回到底部。收藏夹中的额度跟随鼠标悬停或键盘聚焦的模型，无需切换当前会话。底部横向滚动条在停止操作约 0.9 秒后隐藏，键盘聚焦时保持可见。
- **自动刷新额度**：默认关闭，沿用原悬停刷新开关。启用并显示额度后，查看额度明细满 2 秒、同一引擎完成 5 次主对话请求，或随机间隔 15–30 分钟时可触发检查。每个引擎的自动检查至少间隔 5 分钟，不影响手动检测。
- **自动刷新的账号范围**：需要已有额度数据，且能确认当前使用 OAuth。Codex 和 Claude Code 通过原生账号接口核验；Copilot、Antigravity、Grok 和 OpenCode 需要 CC Switch 确认唯一可用的直连 OAuth 配置。其他引擎、API Key 和无法确认的账号跳过自动刷新。首次没有数据时，可在引擎配置中点击「检测并刷新」。
- **各引擎额度获取机制**：
  - **Codex / Grok CLI**：直接复用模型目录探测连接返回账户额度窗口。
  - **Claude Code**：通过官方 Agent SDK 的 `/usage` 控制接口读取套餐余量。
  - **GitHub Copilot**：通过 Copilot CLI SDK 服务读取账户配额池。
  - **Antigravity**：调用 CLI 内置 `/usage` 命令解析多池额度与重置时间。
  - **Cursor**：在隔离的空临时目录后台启动官方 CLI，待补全就绪后查询 `/usage`（可通过 `cursor.quotaWarmupMs` 调整预热等待，默认 `5000` 毫秒），呈现套餐内总额度、Auto 与 API 使用比例。
  - **OpenCode**：当 CLI 登录了包含 OpenCode Go 额度的 Console 工作区时，通过仅监听本地回环的 CLI 服务读取 5 小时、周度与月度额度。
  - **ZCode**：自动读取桌面端已启用的个人官方 GLM Coding Plan（智谱 `bigmodel` 或国际版 `zai`）只读额度接口；也可设 `zcode.codingPlanQuota: false` 关闭，或通过专用宿主环境变量（匹配 `^DSH_[A-Z0-9_]+_KEY$`）显式指定查询密钥。
- **本地缓存**：最近一次成功查询保存在插件数据目录的 `native-quota.json` 中。重启后可先显示上次结果；自动刷新失败时保留已有数据。

---

<a id="handoff-and-notes"></a>
## 4. 跨引擎上下文交接、共享笔记与会话引用

### 4.1 智能上下文交接（`dsh.handoff.v2`）

DSH 与外部引擎共用同一套交接策略。切换需要交接时，Together 会在会话的交接目录生成有界信封 `dsh.handoff.v2.json` 和可分页的历史转录。

可在 **设置 → 智能体引擎 → 协作与交接** 选择四种交接模式（`handoff.mode`）：

| 交接模式 | 适用场景 | 传递内容与降级顺序 |
| :--- | :--- | :--- |
| **`auto`（默认推荐）** | 日常多引擎接力 | 优先使用新鲜的会话笔记（默认 30 分钟内）；否则请上一个引擎摘要；失败时用本地确定性摘录。 |
| **`summary`** | 切换时提炼前文重点 | 请上一个引擎生成有预算上限的交接摘要；来源不可用或超时时用本地摘录。 |
| **`notes`** | 由主代理主动维护严谨检查点 | 直接以共享会话笔记作为核心交接载体，辅以最近对话尾部片段。 |
| **`minimal`** | 极低延迟切换或超长探索性会话 | 只传轻量引用。外部引擎可用 `dsh_context_read` 分页读取历史，DSH 则收到转录文件位置。 |

- **切回 DSH**：历史已在交接预算内则原样保留；否则按照所选策略生成检查点，只替换模型可见的旧历史，原始事件不变。目标模型声明了上下文容量时，会为当前输入和输出预留空间后再确定检查点大小。如果超限的是当前输入或固定提示词，缩短旧历史无法解决。
- **不重复调用摘要模型**：外部引擎运行时，Together 在 DSH 的自动摘要请求到达供应商前拦截。没有按轮次跳过压缩接口的官方宿主仍可能记录一次已跳过的尝试。普通 DSH 原生轮次的压缩不变；如果上一个引擎就是 DSH，所选交接策略仍可明确请求 DSH 生成摘要。
- **原生会话热续接**：若你从 DSH → Codex → Claude → 再切回 **Codex**，插件不会新建空白 Codex 会话，而是直接恢复此前绑定的原生 Codex 线程，并仅将离开期间新增的对话轮次增量同步过去，最大化复用原生 KV Cache。

### 4.2 跨引擎共享笔记（`dsh_notes_*`）

所有受管外部引擎与 DSH 本身共享同一套持久化笔记工具（并提供客户端右侧边栏**共享笔记面板**实时查看与编辑）：

- **`scope: "session"`（会话笔记，默认）**：记录当前会话的目标、已确认方案、修改路径、待办事项与交接检查点。
- **`scope: "project"`（项目笔记）**：仅沉淀跨会话长期复用的已验证项目事实（如仓库架构约定、特殊构建环境要求），避免重复踩坑。
- **工具集与容量**：提供 `dsh_notes_read`（16 KiB 字节分页与关键词过滤）、`dsh_notes_append`（带时间戳追加条目）与 `dsh_notes_write`（整份紧凑重写，单文件上限 **64 KiB**）。

### 4.3 轻量 `@会话` 引用与 `dsh_session_query` 跨会话查询

- 在输入框使用 `@会话标题` 引用其他历史对话时，默认开启 `lightweightSessionReferences: true`：仅向模型注入目标 `@sessionId` 与按需读取提示，不会一次性把整篇旧对话硬塞进当前上下文。
- 外部引擎通过绑定会话的 MCP 连接使用 **`dsh_session_query`**。仅当宿主提供查询服务且本轮 Agent 获准使用该工具时，Together 才会列出并转发它。全局会话指针连接不提供跨会话查询。
  - `action: "search"`：在当前工作目录所属历史会话中按关键词全文检索（支持按 `role: "user" | "assistant"` 过滤，每页返回命中会话 ID、标题、消息序号 `seq` 与正文摘录）。
  - `action: "read"`：传入精确 `sessionId` 分页读取任意历史会话正文（不受当前工作目录限制；支持 `throughSeq` 定位与 `nextCursor` 续页，每页上限 12 KiB）。

在 DSH 0.3 上，支持 `togetherHost.isExternalToolTurn(agent)` 的工具搜索插件只在原生回合延迟工具发现。外部回合仍按本轮工具快照和共享设置生成清单。

### 4.4 运行中同轮引导（Mid-Turn Steering）

当外部引擎正在执行当前轮次时，如果你在输入框继续发送补充指令：
- **Codex**：通过原生 `turn/steer` 实时注入正在运行的轮次。
- **Claude Code**：通过保持打开的会话输入流直接送达当前活跃连接。
- **六大 ACP 引擎**：自动向当前活跃进程发送 `session/cancel`（等待取消超时 `steerCancelTimeoutMs` 默认 `10000` 毫秒），随即在**同一个原生会话与同一个 DSH 回合内**无缝携带新指令继续执行。
- **ZCode**：因底层协议不接受运行中并发注入，新消息会安全进入队列并在当前轮收尾后立即作为下一轮执行。

---

<a id="tools-and-approvals"></a>
<a id="review-approvals"></a>
## 5. DSH 工具共享、统一权限与 AI 自动审批

### 5.1 向外部引擎共享 DSH 工具与技能

在 **设置 → 智能体引擎 → 协作与交接** 中，可将宿主已安装的 DSH 插件工具按需勾选开放给外部引擎：

- **自动 MCP 桥接**：被勾选的宿主工具会以 `dsh_tool_<工具名>` 注入外部引擎的专属本地 MCP 服务中（例如联网读取、论文检索、远端设备 `remote_*`、图像生成等），执行结果与 DSH 原始内容和元数据关联保存。
- **原生交付与智能界面（GenUI）**：
  - 共享 `present` 工具后，外部引擎可将生成的文档、表格、压缩包等直接声明为 DSH 底部正式交付物卡片。
  - 共享 `render_ui` / `artifact` 工具或加载 `genui` 技能后，外部引擎可在回复中渲染交互式图表与组件面板。
- **宿主辅助工具**：内置提供 `dsh_open_file`（在 DSH 侧栏打开工作区文件）、`dsh_job_run` / `dsh_job_output` / `dsh_job_kill`（托管耗时后台构建与测试任务）以及 `dsh_skill_read`（按目录名称按需读取宿主技能全文，避免首轮全量塞入技能正文）。

### 5.2 统一权限评估链

无论调用来自外部引擎的原生工具，还是跨引擎调用已共享的 DSH 工具，需要审批的操作都遵循统一的四层判定顺序：

1. **黑名单规则（Denylist）**：命中禁止模式的操作立即拦截拒绝。
2. **白名单规则与精确免审工具（Allowlist）**：常规已知工具可匹配规则放行；未分类的第三方 DSH 插件工具只能通过**精确勾选工具名**免审，不可被宽泛文本通配符意外放行。
3. **AI 自动审批审查员（Auto-Approve Reviewer）**：当会话权限档选中 **自动审批（`auto-approve`）** 时，由配置的审查模型结合当前用户意图评估命令或工具的实际副作用——低风险读写、构建与测试自动批准并在工具卡内展示风险等级与判断理由；高风险或破坏性操作自动转交人工确认。
4. **人工审批弹窗**：其余未命中规则的请求统一弹出 DSH 审批卡片由用户拍板。

> **触发范围说明**：在 **设置 → 权限与审批** 中，「仅原生请求」（新安装默认）仅审查各外部引擎主动发起的权限请求与受门控的跨界工具（默认含 `mcp__` 前缀工具及禁网状态下的 `web_fetch` / `web_search`）；切换为「主动审查」（`reviewNativeTools: true`）后，还会对宿主原本允许的有副作用原生工具（如 `bash`、`write`）进行前置审查。

在「仅原生请求」模式下，无论宿主在全局还是通过智能体预设注册 `read`、`glob`、`skill`、`bash` 等内置工具，调用都遵循 DSH 的原生权限策略。如果智能体自行注册同名工具替换 `read`，该工具不能继承原生豁免，Together 仍按未分类工具审查。

DSH 应用供应商或模型目录变更后，**审查模型**下拉框随即刷新，无需等待目录缓存到期。刷新保留已选模型和尚未保存的规则。

### 5.3 AI 自动审批容错与自定义 Profile 接入

- **重试与故障策略**：**最多审查次数（含首次）**可设为 `1–5`（默认 `2` 次）。重试的是审查请求，不是工具操作。审查服务超时或失败时，可转交人工、拒绝本次调用并向 Agent 返回错误，或放行允许范围内的原生请求。未分类的插件工具不会因服务故障而静默放行。
- **拒绝本次调用并向 Agent 返回错误**：工具不执行，Agent 可以继续其他工作，受阻时再请你协助。服务故障不等于你点了拒绝。Claude Code 和 ZCode 直接收到拒绝原因；Codex 尝试在本轮补充原因，不支持追加输入时仍记录工具错误。对只能返回拒绝选项的 ACP 引擎，若原生请求以 `end_turn` 结束，Together 在原会话、本轮内最多补送一次诊断，不重放命令。取消或明确拒绝不会触发补送。
- **本地审计日志**：按审批开始时间（UTC 月份）分文件记录操作、模型路由、重试和结果。重启后可回查历史；模型可参考同一会话最近的裁决，但历史记录不授予权限。Host 默认缓存最近访问的 32 个会话（`reviewCacheSessions`），每个最多 50 条。首次回查由工作线程分块建索引，可能需要等待；此后按新增内容更新。
- **自定义 Profile 预设接入**：DSH 启动时，若宿主存在标准 `sandbox: workspace-write` + `approval: ask` 预设但尚未定义 `auto-approve`，插件会自动在聊天框左下角权限菜单注入 **自动审批** 选项。若你的自定义 Profile 使用了其他预设 ID，只需将该 ID 填入插件配置的 `autoApprovePresets` 数组即可接入 AI 审查。


### 5.4 共享工具卡片与原始结果

获准执行共享工具时，Together 保存原工具名、参数、完整结果内容块和展示元数据。MCP 文本响应包含唯一结果标记。原生 Harness 返回该标记后，Together 核对执行会话、轮次和显示归属，再恢复工具卡。直接调用保留原生 ID；一个包装调用包含多次共享调用时，每次实际执行各有一张只用于显示的卡片。显示和回放都不会再次执行工具。

主会话和投影的原生子会话使用标准工具事件；配置成员把结果保留在只读的活动回放中。已注册的插件工具视图可以使用原始内容和元数据，包括图片附件引用。MCP 调用成功不代表 GUI 已完成渲染。缺少标记、回执无效或内容不受支持时保留原生输出；成员视图需要自己的子 slot 时，仍回退到现有简单行。工具仍须启用并通过正常的 DSH 审批链。

---

<a id="team-and-subagents"></a>
## 6. 跨引擎团队协作与外部子代理树映射

### 6.1 配置跨引擎预设团队成员（Configured Team Members）

在 **设置 → 智能体引擎 → 团队成员** 中，你可以把不同引擎与模型组合成可复用的专家职务模板（支持以 **DSH**、**Codex**、**Claude Code**、**ZCode** 或 ACP 类 Harness（**GitHub Copilot**、**OpenCode**、**Antigravity**、**Cursor**、**Grok CLI**、**Kimi Code**）作为团队成员底座）。成员不能启动产品自带的子代理：Codex 和 Claude Code 关闭该功能，ZCode 会话创建时不带 `Agent` 和 `Task` 工具，ACP 成员在产品为子代理请求权限时被拒绝；不请求权限就启动子代理的 ACP 产品无法用这种方式阻止。

- **精细化角色定义**：每个职务模板可独立设置名称、职责说明、底座引擎、指定模型、思考强度、可用工具范围、最大并发实例数以及专属角色提示词。选择器随 DSH 模型注册表更新，并与引擎设置、聊天选择器共享外部目录刷新结果。展开外部成员配置时会重新检测目录；外部 CLI 不会持续推送目录变化。已保存的模型若不在成功读取的目录里，会保留为当前选中值并标记不可用，直到你改选。
- **主代理协同编排**：获得用户授权委派后，任意引擎担任的主代理均可调用：
  - `list_team_members`：查看已配置的跨引擎专家职务目录。
  - `spawn_team_member`：启动指定职务的子代理，任务结束时通知主代理。主代理正在使用外部引擎时，会在空闲后自动处理待收的汇报和结束通知。与隐藏任务同时取出的汇报留到普通回合处理，不会混入隐藏任务的提示词。
  - `get_team_member_output` / `send_message` / `interrupt_team_member`：分页读取成员输出、多轮追问续跑或中断正在运行的子回合。主代理使用外部引擎时，如果在同一回合内收到完整输出，且能唯一对应到已排队的完成通知，这条通知就不会再次唤醒主代理。主回合结束后成员才完成，仍会正常唤醒。只读了部分输出、无法确认已读时，完成通知会保留；成员单独发送的汇报也会保留。
  - `team_task_create` / `list` / `get` / `update`：通过带 CAS 修订号保护的共享任务看板协调多成员依赖与写入目录范围（`write_scopes`）。
- **Kimi Code 成员**：请在成员设置中明确选择「自动审批」。普通子会话默认不能回答原生审批请求，Together 不会自动替你开启权限。Kimi Code 可以担任主代理或普通成员，不支持 `task-only`。
- **盲审隔离模式（`contextMode: "task-only"`）**：调用 `spawn_team_member` 时传入 `contextMode: "task-only"`，子代理将在无项目文件、无工具权限的纯净隔离路由中仅凭任务内联材料独立作答，非常适合双盲代码审稿或方案匿名打分。

原生成员的会话按顺序显示文字说明和工具调用。每次调用都使用 Desktop 为该工具注册的卡片，与主会话中的调用相同：读取的文件可从卡片打开，编辑显示差异。没有注册卡片的工具，或卡片无法渲染的记录，保留可展开参数和结果预览的简单行。核验后的共享结果保留原始内容与元数据；其他原生卡片使用通用元数据推导。打开正在运行的回合即可查看当前进度，不必等下一条助手消息。重开已完成的回合仍可查看记录的过程。工具由原生引擎执行，DSH 只展示，不重复执行。

原生权限请求会把引擎提供的实际操作参数交给 DSH 审查器。成员工具卡显示这次调用的审查进度和结果，重开会话也可查看。不含调用 ID 的旧审查记录无法关联到具体卡片。

### 6.2 外部 Harness 原生子代理与后台任务自动映射

除了显式配置的跨引擎团队成员外，当外部引擎在执行过程中**自行使用其原生子代理机制**时，DSH Together 会自动将其投影为标准 DSH 视图：

- **任务管理树可视化**：Claude Code 原生派生的 `Agent` / `Task` 子代理，以及 Codex 派生的协作子代理，会自动以子节点形态实时呈现在 DSH 右侧栏的**任务管理树（Subagent Tree）**中，直观展示主从拓扑、当前调用的工具状态与阶段进展。
- **各产品覆盖范围**：Claude Code 子代理实时写入子会话。Codex 子代理线程在父回合运行期间从 rollout 存储读取（每 1.5 秒读取一次），其调用使用与实时 Codex 条目相同的 DSH 卡片。ZCode 把子代理的调用转发到父会话，直接显示在父会话中。ACP 类 Harness（Antigravity、Cursor、OpenCode、GitHub Copilot、Grok、Kimi Code）只报告发起调用和结果，因此识别出的发起调用显示为子代理分组中的 `subagent_task` 卡片，不包含子代理自身的步骤。
- **后台任务栏联动**：Claude Code 的后台任务与 `Monitor` 监控作业会同步映射到 DSH 底部的**后台任务（Background Jobs）**列表中，实时刷新运行状态与累计耗时，并支持在面板中一键请求停止任务。


### 6.3 原生计划与待办

Together 将 ACP v1 的 `plan` 通知、Codex 的 `turn/plan/updated`、成功的 `TodoWrite` / `todo_write`、Antigravity 的 `update_steps` 及 Claude 的 `TaskCreate` / `TaskUpdate` / `TaskList` 显示为 DSH 待办列表。这些是观察到的快照，不是新执行的 DSH 工具。成功的空快照清空列表；重复结果或失败结果不更新列表。原生并行的多个 `in_progress` 项保持并行。`blocked`、`failed` 等不支持的状态保留在原始工具记录中，不伪装成已完成任务。

主会话、配置成员和投影子会话各自持有自己的待办事件。Claude 增量任务 ID 只在同一会话目录、同一原生 Harness 绑定内恢复；新绑定不会继承其他线程的任务 ID。仅恢复缓存不会重新发布旧列表。这项显示同步不调度任务、不创建 Team 任务板条目，也不改变后台任务与子代理生命周期。没有原生任务事件的子会话不会被推测出待办列表。

---

<a id="configuration"></a>
## 7. Cordis Profile 配置参考

绝大多数常用选项均可直接在 **设置 → 智能体引擎** 图形界面修改并实时生效。若需在自定义 `cordis.yml` / Overlay 中声明式固化团队部署配置，可在 `dsh-harness-together` 插件条目下按需传入以下字段：

### 7.1 全局、交接与团队配置

| 字段路径 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `newConversation.harness` | `HarnessId` | `'dsh'` | 新建无历史会话时的默认智能体引擎（兼容旧字段 `defaultHarness`）。 |
| `newConversation.mode` | `'default' \| 'plan'` | `'default'` | 新建会话时的默认运行模式（兼容旧字段 `defaultMode`）。 |
| `handoffRoot` | `string` | `'.dsh/handoffs'` | 存放会话绑定与交接文档的目录（相对工作区根目录或绝对路径）。 |
| `maxHistoryMessages` | `number` | `200` | 单次交接最多扫描归档的历史消息条数。 |
| `lightweightSessionReferences` | `boolean` | `true` | 将 `@会话` 引用转写为轻量 `@sessionId` + `dsh_session_query` 查阅提示。 |
| `modelProbeWarmup` | `boolean` | `false` | 插件加载时是否预热探测非 ACP 引擎的模型目录。 |
| `modelInsightsRefreshHours` | `number \| false` | `168` | 模型信息卡快照后台更新间隔（小时，范围 `1–720`）；设为 `false` 仅用内置离线快照。 |
| `cliInstallTimeoutMs` | `number \| false` | `1200000` | 下载、解包和验证 CLI 的总时限（毫秒）。设为 `false` 禁止新安装，不改变已选组件。 |
| `cliDownloadIdleMs` | `number` | `20000` | 单次请求等待进度的时限（毫秒）。npm 按每 256 KiB 刷新，其他来源按数据块刷新。 |
| `cliDownloadParallelism` | `number` | `6` | 支持分段的校验包最多同时下载的分段数（整数 `1–8`）。 |
| `pluginUpdateTimeoutMs` | `number` | `15000` | 已认证用户手动检查 GitHub Release 的超时（毫秒），包括响应正文读取。 |
| `autoApprovePresets` | `string[]` | `['auto-approve']` | 触发插件 AI 自动审批审查员的权限预设 ID 列表。 |
| `gatedToolPrefixes` | `string[]` | `['mcp__']` | 强制纳入 DSH 审批门控的工具名前缀列表。 |
| `reviewNativeTools` | `boolean` | `true` | 主动审查模式开关（图形界面可随时切换为仅审查原生权限请求）。 |
| `network` | `boolean` | `false` | 沙箱轮次是否默认放行联网工具（`false` 时调用 `web_fetch`/`web_search` 需经审批）。 |
| `handoff.mode` | `'auto' \| 'summary' \| 'notes' \| 'minimal'` | `'auto'` | 跨引擎交接信封策略。 |
| `handoff.summaryBudgetTokens` | `number` | `1200` | 交接摘要的目标 Token 预算上限（`256–65536`）。 |
| `handoff.summaryTurnTimeoutMs` | `number` | `20000` | 生成交接摘要的单次超时毫秒数。 |
| `handoff.notesFreshnessMs` | `number` | `1800000` | `auto` 模式下优先采用共享会话笔记的保鲜时间窗口（毫秒）。 |
| `handoff.transcriptTailKiB` | `number` | `256` | 导出供分页读取的对话转录尾部大小上限（KiB）。 |
| `handoff.envelopeCapKiB` | `number` | `64` | 注入首轮提示的交接信封体积硬上限（KiB）。 |
| `handoff.injectUnifiedSkill` | `boolean` | `true` | 是否向外部引擎技能目录写入统一跨引擎交接技能。 |
| `handoff.injectNotesSkill` | `boolean` | `true` | 是否向外部引擎技能目录写入共享笔记使用规范技能。 |
| `team.maxDepth` | `number` | `3` | 配置型团队成员允许的最大递归委派层级（`1–16`）。 |
| `team.outputPageChars` | `number` | `12000` | `get_team_member_output` 单页返回的最大字符数（`256–65536`）。 |
| `team.catalogPageSize` | `number` | `50` | `list_team_members` 单页返回的职务条数上限（`1–128`）。 |

### 7.2 各引擎适配器专属配置

| 命名空间与字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| **`codex.enabled`** | `boolean` | `true` | 是否在当前 Profile 暴露 Codex 引擎。 |
| **`codex.launchMode`** | `'system' \| 'bundled'` | `'system'` | 使用本机 Codex 或独立准备的固定兼容版本。 |
| **`codex.binaryPath`** | `string` | `PATH` 自动解析 | 系统模式下 `codex` 可执行文件的绝对路径。 |
| **`codex.home`** | `string` | `~/.codex` | 为受管 Codex 进程指定独立的 `CODEX_HOME` 隔离目录。 |
| **`codex.attachedOwner`** | `boolean` | `true` | 线程被其他桌面客户端持有时，是否通过本地 IPC 委托该客户端执行。 |
| **`codex.model` / `codex.effort`** | `string` | 沿用原生配置 | 默认模型 ID 与思考强度覆盖。 |
| **`codex.stallMs`** | `number` | `60000` | 流静默多久后主动轮询轮次记录做存活确认与追赶（毫秒）。 |
| **`codex.recoverDeadlineMs`** | `number` | `600000` | 连接断开重连后持续追踪同一轮次记录的最长时限（毫秒）。 |
| **`claude.enabled`** | `boolean` | `true` | 是否暴露 Claude Code 引擎。 |
| **`claude.model` / `claude.effort`** | `string` | 沿用原生配置 | 默认模型 ID 与思考强度覆盖。 |
| **`claude.modelOverrides`** | `Record<string, string>` | `{}` | 将 Claude 能力档映射到具体网关模型 ID（兼容严格角色网关）。 |
| **`zcode.enabled`** | `boolean` | `true` | 是否暴露 ZCode 引擎。 |
| **`zcode.binary` / `zcode.home`** | `string` | 自动探测桌面端 | 显式指定 `zcode.cjs` 脚本路径或 `.zcode` 安装根目录。 |
| **`zcode.codingPlanQuota`** | `false \| { platform, apiKeyEnv, timeoutMs? }` | 自动识别 | 设为 `false` 关闭额度查询，或指定 `bigmodel` / `zai` 与 `DSH_*_KEY` 环境变量名。 |
| **`<acp>.enabled`** | `boolean` | `true`（按本机可用性展示） | 适用于 `copilot`、`opencode`、`antigravity`、`cursor`、`grok`、`kimi`。显式设为 `false` 可在 Profile 层锁定禁用。 |
| **`<acp>.binaryPath`** | `string` | `PATH` 自动解析 | 对应官方 CLI 可执行文件的绝对路径。 |
| **`<acp>.model`** | `string` | 沿用 CLI 默认 | 默认模型 ID。 |
| **`<acp>.startupTimeoutMs`** | `number` | `45000`（Kimi Code），其他为 `15000` | ACP 子进程握手与建连超时时间（毫秒）。 |
| **`<acp>.steerCancelTimeoutMs`** | `number` | `10000` | 同轮引导时等待 `session/cancel` 结算的超时时间（毫秒）。 |
| **`cursor.quotaWarmupMs`** | `number` | `5000` | Cursor 后台 `/usage` 额度探测预热毫秒数。 |
| **`<任意引擎>.env`** | `Record<string, string>` | `{}` | 在宿主凭据清洗之后附加给对应引擎子进程的环境变量。 |
| **`<任意引擎>.disposeGraceMs`** | `number` | `3000` | 终止受管子进程时从温和退出升级到强制结束的宽限毫秒数。 |

**最小配置示例（`cordis.yml` 片段）：**

```yaml
plugins:
  dsh-harness-together:
    newConversation:
      harness: dsh
      mode: default
    handoff:
      mode: auto
    codex:
      launchMode: system
    claude:
      enabled: true
```

---

<a id="troubleshooting"></a>
<a id="understand-the-implementation"></a>
<a id="known-limitations-and-deferred-work"></a>
## 8. 数据目录、诊断与常见问题排查

### 8.1 本地文件与数据存储布局

插件严格保持已发布的 DSH Session JSONL 格式不变，所有跨引擎状态均通过独立 Sidecar 与插件数据目录维护：

| 路径位置 | 存储职责 |
| :--- | :--- |
| `<workspace>/.dsh/handoffs/<sessionId>/state.json` | 当前会话选定的引擎、模式、模型以及已绑定的各外部引擎原生 Session ID。 |
| `<workspace>/.dsh/handoffs/<sessionId>/dsh.handoff.v2.json` | 最近一次跨引擎切换生成的有界交接信封与分页转录索引。 |
| `<handoffDirectory>/native-tasks/<bindingHash>.json` | 同一原生绑定的增量任务 ID 与最后观察状态。 |
| `<handoffDirectory>/shared-tool-results/<uuid>.json` / `<uuid>.owner` | 共享工具的原始结果及其唯一显示归属，随会话侧车保留。 |
| `~/.dsh/federated-harness/settings.json` | 图形界面保存的引擎开关/排序、外观偏好、共享工具清单、自动审批与运行路径配置。 |
| `~/.dsh/federated-harness/catalog-cache.json` | 各外部引擎最近一次成功探测的模型目录缓存。 |
| `~/.dsh/federated-harness/native-quota.json` | 各外部引擎最近一次成功查询的套餐额度快照。 |
| `~/.dsh/federated-harness/model-insights.json` | 模型信息卡公开基准得分与原厂价格快照缓存。 |
| `~/.dsh/federated-harness/sessions/<sessionId>/notes.md` | 当前会话的跨引擎共享会话笔记。 |
| `~/.dsh/federated-harness/projects/<projectHash>/notes.md` | 当前工作区的跨会话长期共享项目笔记。 |
| `~/.dsh/federated-harness/auto-approve-audit.jsonl` | 只读旧日志。新版本不追加、不删除。 |
| `~/.dsh/federated-harness/auto-approve-audit.jsonl.d/` | `YYYY-MM.jsonl` 是新日志，`offsets-v1.sqlite` 是可重建的位置索引。日志可能包含敏感操作参数。分月不自动删除旧记录；需要节省空间时，请退出应用后将不再查询的完整旧日志或已结束的月份移到受保护的归档目录。移走的记录将无法回查。 |

### 8.2 内置诊断工具

1. **运行环境检测**：打开 **设置 → 智能体引擎 → 常规 → 引擎配置**，展开任意引擎点击**检测并刷新**，可直接查看解析到的二进制绝对路径、CLI 版本号、模型列表与未显示额度的具体原因（悬浮在刷新按钮上亦可查看提示）。
2. **指令调试（Instruction Debugging）**：在「设置 → 常规」开启**指令调试**后，每轮注入给外部引擎的系统规则、交接信封、技能目录路径与共享工具清单都会生成可检视的追踪记录，方便核查上下文边界。

### 8.3 常见问题与已知边界

- **Q：续接 Codex 对话时，Together 会补录什么？**
  - **A**：Together 根据 Codex 近期历史中匹配的项目 ID，只补录还没显示的尾部。这不会重新执行工具或改写已有的 DSH 记录。没有匹配项时不导入该段历史。
- **Q：如何识别外部引擎的轮次中断？**
  - **A**：外部引擎报告本轮中断且 DSH 未发起取消时，会话记录 `FEDERATED_HARNESS_INTERRUPTED`。该错误码不代表某种具体原因，也不会触发 DSH 原生模型请求重试。
- **Q：我已经安装了 Cursor / Antigravity 桌面版，为什么引擎列表里看不到或提示未安装？**
  - **A**：在「运行组件」自动准备 `agent`（Cursor）或 `agy`（Antigravity），按厂商要求配置账号，再点击「检测并刷新」。桌面 IDE 不能替代对应的 CLI。
- **Q：为什么 ACP 引擎有版本号却没有模型？**
  - **A**：版本号不能证明程序支持 ACP。先核对界面显示的实际路径，再点「检测并刷新」。只有本次检测从所选组件读到非空的原生模型列表，快速接入才会显示「可复用」。缓存和备用列表不算。报错会区分启动程序、初始化 ACP（`initialize`）、创建会话（`session/new`）和读取模型。Cursor 优先用 `cursor/list_available_models` 直接读模型。需要登录时会单独提示。
- **Q：为什么 ZCode 找不到命令行工具？**
  - **A**：ZCode 没有独立 CLI，插件直接复用 **ZCode 桌面客户端**内置的运行时。见 [ZCode 配置](#zcode-zcode)。
- **Q：Windows 上配置了 `codex` 但启动报错？**
  - **A**：请确认使用的是原生 `codex.exe` 而非 `.cmd` / `.bat` 脚本或 WSL 内路径；若刚装完 CLI，可在「设置 → 常规 → 引擎配置 → Codex」点击检测或重启一次 DSH Desktop 以刷新系统 `PATH`。
- **Q：使用第三方 Claude 兼容网关时，部分新模型提示角色不支持？**
  - **A**：部分中转网关只接受严格的 `user` / `assistant` 消息角色。请在配置中设置 `claude.modelOverrides` 映射到实际网关模型 ID，使 SDK 自动采用兼容请求格式。
- **Q：在外部客户端（如独立的 Claude 终端或 Codex 窗口）里单独聊的内容会自动出现在 DSH 聊天记录里吗？**
  - **A**：不会自动反向导入。DSH Together 负责同步并持久化所有**从 DSH 发起**的轮次；若轮次中途取消或外部工具已改动文件，**当前工作区文件与 Git 状态始终作为唯一真实权威**（插件不会替你回滚已落盘的代码修改）。

### 8.4 外部 Harness 的终止错误码

原生轮次在未被 DSH 取消时失败，使用下列稳定分类。优先读取结构化代码、HTTP 状态和原因链；无法识别的失败使用 `FEDERATED_HARNESS_FAILED`，而不是 `UNKNOWN`。普通工具执行失败仍是工具结果，不等于 Harness 整轮失败。DSH 实际取消仍保持 aborted。分类不新增自动重发或重试预算；配置的外部成员仍不进行 LLM 重试。

| 错误码 | 含义 |
| :--- | :--- |
| `FEDERATED_HARNESS_TIMEOUT` | 已报告的超时或响应期限 |
| `FEDERATED_HARNESS_TRANSPORT` | 连接、DNS 或流传输失败 |
| `FEDERATED_HARNESS_AUTH` | 认证或授权被拒绝 |
| `FEDERATED_HARNESS_RATE_LIMIT` | 请求限流 |
| `FEDERATED_HARNESS_CONTEXT_LIMIT` | 上下文窗口超限 |
| `FEDERATED_HARNESS_QUOTA` | 用量或账单额度耗尽 |
| `FEDERATED_HARNESS_PROCESS_EXIT` | 明确观察到进程或标准输出退出 |
| `FEDERATED_HARNESS_PROTOCOL` | 帧损坏或不受支持的 RPC 请求 |
| `FEDERATED_HARNESS_INTERRUPTED` | 未被 DSH 取消的原生中断 |
| `FEDERATED_HARNESS_FAILED` | 无法细分的终止失败 |
