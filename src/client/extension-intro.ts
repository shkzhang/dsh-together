/**
 * Bilingual rich-text documentation catalog for Harness Together's curated extensions.
 * Each document combines hero metadata, showcase illustrations, structured feature cards,
 * workflow steps, command/config tables, and callout tips.
 */
import { extensionIllustrations, type ExtensionIllustration, type IntroLocale } from './extension-illustrations.ts'
import type { Extension } from './extension-manager.ts'

export type RichBlock =
  | { readonly kind: 'heading'; readonly text: string }
  | { readonly kind: 'paragraph'; readonly text: string }
  | { readonly kind: 'highlights'; readonly items: readonly { readonly title: string; readonly description: string }[] }
  | { readonly kind: 'steps'; readonly items: readonly { readonly title: string; readonly detail: string }[] }
  | { readonly kind: 'table'; readonly headers: readonly [string, string]; readonly rows: readonly (readonly [string, string])[] }
  | { readonly kind: 'callout'; readonly tone: 'info' | 'tip'; readonly title: string; readonly text: string }

export interface ExtensionIntroDoc {
  readonly name: Extension
  readonly tagline: string
  readonly summary: string
  readonly badges: readonly string[]
  readonly gallery: readonly ExtensionIllustration[]
  readonly blocks: readonly RichBlock[]
}

const DOCS: Record<IntroLocale, Record<Extension, Omit<ExtensionIntroDoc, 'name' | 'gallery'>>> = {
  zh: {
    'dsh-orbit': {
      tagline: '多 Agent 调度台，统一分派、验收并追踪跨工作区并行任务',
      summary: '在左侧栏提供独立的 **Orbit 调度台**。你可以一次性交代多项任务，由调度器（Router）按职责与路由策略自动挑选最合适的 Harness 与模型并行执行、独立验收，并支持定时任务、自动化条件和只读邮箱触发器。',
      badges: ['多 Agent 并行调度', '策略与职责路由', '定时 / 条件 / 邮箱触发器', '独立运行或联动 Together'],
      blocks: [
        { kind: 'heading', text: '核心特性' },
        {
          kind: 'highlights',
          items: [
            {
              title: '任务拆解、并行派工与独立验收',
              description: '调度器按任务依赖管理并发线程，自动跟进执行进度，并在执行完成后独立复核验收，必要时挂起等你确认。',
            },
            {
              title: '多策略职责路由与思考强度',
              description: '内置智能、均衡、高效三套策略并支持自定义策略；按职责维护模型优先级，自动结合模型资料与额度状态选路。',
            },
            {
              title: '定时、自动化条件与只读邮箱触发器',
              description: '支持 Cron 定时提醒、无 Shell 的任务/线程状态条件触发，以及不读正文的只读 IMAP/OAuth 邮件提醒。',
            },
            {
              title: '共享笔记记忆与跨会话检索',
              description: '支持「记住…」自动沉淀全局或工作区偏好，并提供 Orbit 专属聊天记录与任务看板检索。',
            },
          ],
        },
        { kind: 'heading', text: '典型使用流程' },
        {
          kind: 'steps',
          items: [
            {
              title: '从左侧栏进入 Orbit 调度台',
              detail: '安装并启用 `@harness-together/orbit` 后，点击左侧导航中的 **Orbit** 入口即可打开调度台。',
            },
            {
              title: '自然交代任务或 @ 指定目标',
              detail: '直接描述需求，或输入 `@` 精准指定 Harness、模型组合、活动线程或工作区，多个任务将自动并行推进。',
            },
            {
              title: '随时调整路由策略与触发器',
              detail: '在「路由」和「触发器」页签中管理各职责的模型优先级，或配置工作日晨报、挂起提醒与只读邮件规则。',
            },
          ],
        },
        {
          kind: 'callout',
          tone: 'tip',
          title: '与 Harness Together 自动升级联动',
          text: 'Orbit 支持仅用 DSH 原生模型独立运行；检测到 **Harness Together** 处于启用状态时，会自动通过 `togetherHost` / `togetherClient` 接口无缝接入所有外部 Harness、模型资料与套餐额度。',
        },
      ],
    },
    'dsh-cc-switch': {
      tagline: '在 DSH 内原生管理全部 19 个 AI 编程工具的供应商、账号额度、MCP、Skills 与用量',
      summary: '内置 **CC Switch** 工作台与顶部快捷切换弹窗，直接共享 `~/.cc-switch/` 数据目录（严格锁定 Schema v31 兼容边界），支持多引擎一键切换供应商/官方账号、查看实时订阅额度、管理代理/路由模式以及与 **Harness Together** 联动刷新模型目录。',
      badges: ['实验性扩展', '19 个工具统一管理', '实时额度与直连/路由切换', '基于 farion1231/cc-switch'],
      blocks: [
        { kind: 'heading', text: '核心特性' },
        {
          kind: 'highlights',
          items: [
            {
              title: '顶部快捷切换 + 完整工作台',
              description: '在 DSH 内一键切换 Codex、Claude Code、Antigravity、OpenCode 等 19 个应用的供应商与官方账号，无需跳出界面或依赖托盘点击。',
            },
            {
              title: '实时额度观测与授权中心',
              description: '支持 Antigravity、Codex、Claude、Copilot、Kimi 等官方登录管理与额度条展示，切号后自动刷新实时余量。',
            },
            {
              title: '与 Together 深度联动',
              description: '自动聚焦 Together 已启用的引擎；切换供应商、编辑配置或恢复快照后自动通知 Together 刷新模型与渠道倍率，并共享账号切换互斥锁。',
            },
            {
              title: '跨平台按需轻量分发',
              description: '主包仅约 700 KB，安装时通过平台子包仅下载当前系统（macOS Apple Silicon / Intel、Windows x64）对应的压缩原生核心。',
            },
          ],
        },
        {
          kind: 'callout',
          tone: 'info',
          title: '开源致谢',
          text: '本扩展基于开源项目 **farion1231/cc-switch**（v4.0.52 · MIT License）构建，诚挚致谢原作者 **Jason Young**（`https://github.com/farion1231/cc-switch`）及上游社区贡献者。',
        },
      ],
    },
    'dsh-intelligent-ui': {
      tagline: '在回答中直接查看图表、操作交互控件',
      summary: '渲染模型写出的图形和交互界面。阅读内联图形不需要配置额外模型。',
      badges: ['SVG', 'OpenUI', 'HTML'],
      blocks: [{ kind: 'steps', items: [
        { title: '让第三方 Harness 主动画图', detail: '启用智能界面后，Together 自动共享绘图提示词、语法检查、预览和作品保存工具。模型可按需读取 `intelligent-ui` 技能。' },
        { title: '给已有回答补图', detail: '自动生成界面默认关闭。开启后选择生成模型、展示方式和默认显示内容。' },
      ] }],
    },
    'dsh-side-chat': {
      tagline: '主对话专注推进，右侧栏随时深挖细节与审阅方案',
      summary: '在 DSH 官方右侧栏中挂载与主会话关联的**独立对话线程**。你可以边跑长任务边在侧栏追问原理、复核改动或拆解思路，并通过 `main_session_records` 工具按需查阅主对话记录，无需把冗长上下文全量复制过去。',
      badges: ['官方右侧栏风格', 'AI 进度摘要', '按需检索主对话', '原生支持多 Harness'],
      blocks: [
        { kind: 'heading', text: '核心特性' },
        {
          kind: 'highlights',
          items: [
            {
              title: '原生会话体验',
              description: '基于标准 DSH 会话实现，天然兼容 **Harness Together**、模型切换、附件与各类输入框插件，并针对窄侧栏优化排版。',
            },
            {
              title: 'AI 欢迎简报与追问建议',
              description: '打开侧边对话时自动提炼主会话进展，生成**进度摘要**与可点击的圆角追问芯片，省去手打背景的麻烦。',
            },
            {
              title: '按需懒加载主对话记录',
              description: '提供 `main_session_records`（`overview` / `list` / `search` / `read`），只在需要时精准拉取主会话片段，节省上下文预算。',
            },
            {
              title: '多条侧边历史与零耦合联动',
              description: '同一主对话支持多条侧边线程快速切换；与 Together 通过 `sideChatContext` 实时联动，也可脱离 Together 独立运行。',
            },
          ],
        },
        { kind: 'heading', text: '典型使用流程' },
        {
          kind: 'steps',
          items: [
            {
              title: '从右侧栏一键展开',
              detail: '点击 DSH 右侧导航中的**侧边对话**图标即可打开，自动关联当前活动的主会话。',
            },
            {
              title: '直接点选建议或自由追问',
              detail: '可点击 AI 生成的追问建议卡片，或直接输入问题（如代码解释、风险排查、方案对比）。',
            },
            {
              title: '按需回溯主会话细节',
              detail: '助手遇到需要核实的上下文时，会自动调用 `main_session_records` 定位并读取对应轮次，不会误改主工作流。',
            },
          ],
        },
        {
          kind: 'callout',
          tone: 'tip',
          title: '配置与权限提示',
          text: '可在「扩展功能 → 侧边对话 → 设置」中自定义 AI 摘要模型与上下文预算。默认侧边对话侧重解释、核查与方案讨论，不会主动发起大规模修改。',
        },
      ],
    },
    'dsh-smart-titles': {
      tagline: '一次轻量请求，同时搞定会话标题、搜索摘要与单色图标',
      summary: '接管 DSH 会话标题生成流程，在**单次辅助模型调用**中同步生成精炼标题、面向检索的会话摘要以及可选的 `24×24` 单色 SVG 侧边栏图标，并无缝覆盖外置 Harness（Codex / Claude Code / ZCode）会话。',
      badges: ['一次请求三合一', '可选单色 SVG 图标', '重命名三视角建议', '支持外置 Harness'],
      blocks: [
        { kind: 'heading', text: '核心特性' },
        {
          kind: 'highlights',
          items: [
            {
              title: '标题 + 摘要 + 图标一步到位',
              description: '一次请求返回 `title`、`description` 与可选单色 `<svg>`，所有图标经过严格安全清洗并自动适配明暗主题（`currentColor`）。',
            },
            {
              title: '可开关图标并自动精简提示词',
              description: '默认启用图标；关闭「添加会话图标」后，插件会自动切换为无图标精简提示词并即时隐藏侧栏图标，保留本地缓存。',
            },
            {
              title: '重命名弹窗多视角候选',
              description: '打开会话重命名弹窗时，自动从**主题范围 / 核心焦点 / 结论要点**生成 3 个候选标题与共享图标，支持一键应用或重新生成。',
            },
            {
              title: '全自动兼容外置引擎',
              description: '外置 Harness 会话不会触发 DSH 原生主请求时，插件自动监听投影输出补全标题；卸载后自动恢复 DSH 原生标题服务。',
            },
          ],
        },
        { kind: 'heading', text: '常用设置项速览' },
        {
          kind: 'table',
          headers: ['设置项', '说明'],
          rows: [
            ['触发时机（`cadence`）', '支持 `首条消息生成`（默认）或 `每次对话更新`，修改后即时生效无需重启。'],
            ['生成模型', '默认自动优先挑选 `deepseek-*-flash` 等轻量模型，也可指定任意已配置的 DSH 模型。'],
            ['生成图标（`includeIcon`）', '默认开启；关闭后侧栏仅保留简洁标题与悬浮描述，同时减少输出 Token 消耗。'],
            ['自定义偏好提示词', '追加在只读内置规则之后，可指定语言风格、前缀格式或专业术语习惯。'],
          ],
        },
        {
          kind: 'callout',
          tone: 'info',
          title: '纯外置 Harness 用户提醒',
          text: '标题生成使用 DSH 自身辅助 LLM 接口；若平时仅使用 Codex / Claude Code，请确保已在「设置 → 模型」中登录 DeepSeek 或配置至少一个可用模型。',
        },
      ],
    },
    'dsh-goal-plus': {
      tagline: '后台任务自动让位 + 独立验收助手，让长周期自主任务更稳可控',
      summary: '在原生 `/goal` 之外提供独立的**增强目标模式**（`/goal-plus` 或 `/增强目标`）。当会话存在运行中的后台任务时自动挂起等待且默认**不消耗轮次**；更支持配置**停止条件与独立隐藏验收助手**（可选 DSH 原生或 Together 外部 Harness 模型），真正做到「验收通过再收尾」。',
      badges: ['后台任务自动让位', '独立停止条件验收', '跨 Harness 验收模型', '兼容 0.2.2 – 0.3.0'],
      blocks: [
        { kind: 'heading', text: '核心特性' },
        {
          kind: 'highlights',
          items: [
            {
              title: '后台任务智能让位',
              description: '回合结束时若检测到同会话存在运行/停止中的后台任务，自动挂起且**不消耗轮次**；任务结算时优先让原生通知唤醒，绝不重复催促。',
            },
            {
              title: '独立停止条件验收助手',
              description: '设置停止条件后，在主代理提交完成（或每轮结束）时自动拉起**隐藏验收子代理**独立核查，未通过则携带具体原因唤醒主会话修复。',
            },
            {
              title: '支持 DSH 与 Together 跨模型验收',
              description: '可在目标控制栏直接挑选任意 DSH 原生模型或 **Together 外部 Harness**（如 Codex、Claude Code、ZCode）担任验收裁判，并可切换思考强度。',
            },
            {
              title: '可视化 Dock 控制栏与验收历史',
              description: '输入框上方独立目标栏支持多行编辑、暂停/恢复/清除、立即验收、保留验收上下文，并可一键打开隐藏验收对话查看全过程。',
            },
          ],
        },
        { kind: 'heading', text: '常用命令速查' },
        {
          kind: 'table',
          headers: ['命令', '作用'],
          rows: [
            ['`/goal-plus <目标>` / `/增强目标 <目标>`', '启动新增强目标（支持同时附带参考文件）。'],
            ['`/goal-plus condition <停止条件>`', '设置独立验收助手的停止条件；传入 `clear` 可关闭验收。'],
            ['`/goal-plus verify`', '手动立即触发一次停止条件验收。'],
            ['`/goal-plus pause` / `resume` / `clear`', '暂停续跑（保留后台任务）、恢复续跑或清除当前目标。'],
            ['`/goal-plus rounds <n>`', '调整最大自动续跑轮次上限（默认 `256`）。'],
            ['`/goal-plus wait on|off` / `job-rounds on|off`', '控制是否等待后台任务、以及后台任务回合是否计入轮次上限（默认不计入）。'],
          ],
        },
        {
          kind: 'callout',
          tone: 'tip',
          title: '与原生 `/goal` 的关系 & 外置引擎自动注入',
          text: '增强目标采用独立快照存储，不修改原生目标数据，也不与原生 `/goal` 冲突。同一会话建议只启用一种自动目标；若启动了原生目标，增强目标会自动退让并保留你的目标文本。启用增强目标后，其工具会自动注册到 Together 的「始终可用工具」列表，外置 Harness 与隐藏验收助手均可直接调用，无需手动勾选。',
        },
      ],
    },
    'dsh-style-plus': {
      tagline: '为 DSH 与 Together 打造的全局材质、精选色卡、星轨动态画布与模块化起始页',
      summary: '全方位升级 DeepSeek Harness 界面美学与桌面操作体验：提供**悬浮层级 / 经典平铺**双窗口架构、**经典实底 / 磨砂玻璃 / 液态玻璃**三种全局材质、7 套精选色卡（含 **Together 专属星轨主题**）、Bento 模块化起始页看板以及左下角事件提醒器。',
      badges: ['磨砂 / 液态玻璃材质', 'Together 星轨联动', 'Bento 模块化起始页', '事件提醒与全文检索'],
      blocks: [
        { kind: 'heading', text: '核心特性' },
        {
          kind: 'highlights',
          items: [
            {
              title: '三档全局材质与悬浮层级布局',
              description: '一键切换实底、磨砂玻璃与液态玻璃，统一覆盖对话区、侧栏、输入框与弹窗；悬浮层级布局分离左侧图标导航轨与圆角阅读舞台，支持长对话 O(1) GPU 合成不掉帧。',
            },
            {
              title: 'Together 专属配色与多引擎实时光晕',
              description: '检测到 **Harness Together** 时自动激活 Together 靛紫星轨主题与动态星座画布，起始页徽标与环境光晕随当前切换的引擎（DSH / Codex / Claude 等）实时变换。',
            },
            {
              title: 'Bento 模块化起始页与全局全文搜索',
              description: '起始页集成 30 天 Token 热力图、本币/美元费用折算、多引擎模型占比与近期对话卡片；增强搜索面板支持中文句内聊天正文检索。',
            },
            {
              title: '左侧轨事件提醒器与插件通知联动',
              description: '左下角铃铛徽标集中汇总后台未读完成对话与待确认交互（自动过滤内部子代理噪音），并向第三方插件开放统一提醒 API。',
            },
          ],
        },
        { kind: 'heading', text: '常用设置分区' },
        {
          kind: 'table',
          headers: ['设置页签', '可定制内容'],
          rows: [
            ['`主题 (Theme)`', '界面架构布局（悬浮层级 / 经典平铺）、7 套精选色卡与自定义四色、全局材质（实底 / 磨砂 / 液态）与动态背景范围。'],
            ['`起始页 (Home)`', 'Bento 看板模板、用量热力图币种与自定义单价、近期工作快捷 `@` 引用。'],
            ['`侧栏与主窗口`', '四种侧栏顶栏布局、右侧栏记忆宽度、最近会话保活、过程组单列折叠卡片与顶部标签条自动显隐。'],
            ['`动效与通用`', '等待行极光流彩、平滑滚动跟随、工作区状态点与隐藏、复制完整 Markdown 对话及窗口位置记忆。'],
          ],
        },
        {
          kind: 'callout',
          tone: 'tip',
          title: '原位设置与无侵入回退',
          text: '安装并启用 `@harness-together/style-plus` 后，可直接在「扩展功能 → 外观风格 → 设置」中原位实时预览并调整所有选项；配色与字体均可独立切回「跟随宿主」，停用插件后不留任何配置污染。',
        },
      ],
    },
    'dsh-rewind': {
      tagline: '一键回溯并重编辑任意已发消息或待处理插话，保留侧边栏排序、置顶与版本快照',
      summary: '为 DeepSeek Harness 与 Harness Together 提供无损消息回溯与重编辑体验：点击任意已发用户消息即可回填至输入框修改重发（完整保留图片与文件附件），旧分支自动存入独立影子仓储并支持随时切回。',
      badges: ['任意消息回溯编辑', '待处理插话原位修改', '保持侧边栏排序与置顶', '影子仓储版本切换'],
      blocks: [
        { kind: 'heading', text: '核心特性' },
        {
          kind: 'highlights',
          items: [
            {
              title: '任意已发消息一键回溯重编辑',
              description: '在每条已发用户消息操作栏增加回溯入口，一键将文字、图片与文档附件回填至底部输入框重编辑，确认重发时自动保持当前 Harness、模型与权限选择。',
            },
            {
              title: '待处理插话原位编辑与撤回',
              description: 'Agent 运行中或空闲时均可直接编辑、撤回或立即发送待处理插话（Pending Steering）；外部 Harness 接管回合时自动进入只读保护。',
            },
            {
              title: '保持侧边栏排序位与置顶状态',
              description: '回溯生成新分支后自动接替原会话在侧边栏中的排序位（兼容默认与手动排序）及置顶状态，旧分支移入影子仓储，不污染归档列表。',
            },
            {
              title: '影子仓储与版本翻页器',
              description: '自动保存回溯前的完整会话快照；原生 DSH 会话支持通过 `< 1/N >` 翻页器或设置页「历史版本家族」随时恢复历史分支。',
            },
          ],
        },
        { kind: 'heading', text: '常用设置项' },
        {
          kind: 'table',
          headers: ['设置项', '说明'],
          rows: [
            ['`回溯前确认`', '点击回溯按钮后弹出轻确认条，防止长对话中误触。'],
            ['`编辑态上下文显示`', '控制重编辑时后续轮次的展示方式（隐藏后续 / 无痕隐藏 / 全部保留）。'],
            ['`全局回溯快捷键`', '自定义快捷键快速回溯最近一条用户消息。'],
            ['`历史版本仓储`', '查看并恢复影子仓储中的历史版本家族，支持全局或按工作区隔离存储。'],
          ],
        },
      ],
    },
    'dsh-remote-ssh': {
      tagline: '将「本地编辑 + 远程执行」与「纯远程开发」变成 DSH 与 Together 的一等能力',
      summary: '在 DeepSeek Harness 内一站式管理多台 SSH 远程主机：支持从 `~/.ssh/config` 导入或直接添加 IP/私钥/加密密码主机，提供**混合全自动增量同步**与**纯远程编辑**双模式、OpenSSH ControlMaster 持久连接池、实时 GPU/CPU/显存监控与同步进度动效、持久化远程后台任务，以及右栏内置远程终端与远程文件预览。',
      badges: ['全自动增量同步', '纯远程读写与检索', 'GPU/CPU 监控与同步动效', '远程终端与文件预览'],
      blocks: [
        { kind: 'heading', text: '核心特性' },
        {
          kind: 'highlights',
          items: [
            {
              title: '主机管理与 OpenSSH 持久隧道池',
              description: '支持一键导入 `~/.ssh/config`（含 `Include`）或直连添加 IP/端口/私钥/加密密码/ProxyJump 主机（密码使用本地 AES-256-GCM 加密保管），内置 ControlMaster 长连接保活与死锁自愈，并自动探测 OS/CPU/GPU 画像。',
            },
            {
              title: '混合全自动同步 & 纯远程双模式',
              description: '每个项目可同时绑定多台主机并配置精细目录/文件同步规则（支持忽略规则、文件大小上限与单设备失败隔离）：已配置推送目录在执行远程命令前全自动增量同步，输入框胶囊同步显示实时进度条；也可切换纯远程模式直接读写远端代码。',
            },
            {
              title: '路径围栏、持久化后台任务与内置终端/文件',
              description: '全部工具、同步引擎、远程终端与远程文件共用同一套本地/远端路径围栏；长时间训练任务可通过 `remote_spawn` 脱离会话持久化运行并在重启后自动续接；右栏直接打开交互式远程终端与远程文件编辑器。',
            },
            {
              title: '与 Harness Together 深度协同',
              description: '与 Together 同驻时自动共享全部远程工具与按项目动态渲染的提示词，自动适配只读/工作区写入/自动审批/完全放行权限模式，并支持通过 `remote://` 链接在 DSH 侧边栏直接预览和回写远程文件。',
            },
          ],
        },
        { kind: 'heading', text: '常用模型工具速查' },
        {
          kind: 'table',
          headers: ['工具分组', '典型能力'],
          rows: [
            ['主机与绑定', '`remote_devices`、`remote_bind`、`remote_unbind` — 查看可用主机、绑定或解除当前项目的远程目录。'],
            ['执行与后台任务', '`remote_exec`、`remote_spawn`、`remote_jobs`、`remote_watch`、`remote_job_kill` — 执行命令并持久化托管长时训练/构建任务。'],
            ['同步与传输', '`remote_sync_rules`、`remote_upload`、`remote_download`、`remote_deliver` — 管理自动同步/忽略规则，以及不限体积的单文件流式传输。'],
            ['纯远程读写检索', '`remote_ls`、`remote_read`、`remote_edit`、`remote_write`、`remote_grep`、`remote_glob` — 在围栏内安全浏览、检索与编辑远端文件。'],
          ],
        },
        {
          kind: 'callout',
          tone: 'tip',
          title: '即装即用与旧数据无损兼容',
          text: '安装并启用 `@harness-together/remote-ssh` 后，左侧栏会出现「远程主机」入口，项目右键菜单也会提供「绑定远程主机…」。未绑定项目时重型远程工具自动隐藏且不注入多余提示词；配置与凭据保存在独立插件数据目录中，升级或切换安装来源不会丢失已配置主机与绑定。',
        },
      ],
    },
  },
  en: {
    'dsh-orbit': {
      tagline: 'Multi-agent dispatch console to route, verify, and track parallel work across workspaces',
      summary: 'Adds a dedicated **Orbit** dispatch panel in the left sidebar. Hand off multiple tasks in one place while the Router matches duties to models, runs worker threads in parallel, independently verifies outputs, and reacts to schedules, condition rules, or read-only mail triggers.',
      badges: ['Multi-Agent Dispatch', 'Duty & Strategy Routing', 'Cron / Rule / Mail Triggers', 'Standalone or Together'],
      blocks: [
        { kind: 'heading', text: 'Key capabilities' },
        {
          kind: 'highlights',
          items: [
            {
              title: 'Parallel dispatch & independent review',
              description: 'Tracks prerequisites and concurrency slots across workspaces, streams live progress, and reviews worker results before marking tasks done.',
            },
            {
              title: 'Duty-based routing strategies',
              description: 'Ships Smart, Balanced, and Efficient strategies plus custom strategies, ranking Harness/model combinations with model catalog and quota context.',
            },
            {
              title: 'Cron, condition, and read-only mail triggers',
              description: 'Run recurring schedules, shell-free state-condition alerts, or header-only IMAP/OAuth mail triggers that never auto-dispatch from untrusted mail.',
            },
            {
              title: 'Shared notes & scoped history search',
              description: 'Say “remember…” to keep global or workspace preferences, and search Orbit chats and linked worker sessions from one timeline.',
            },
          ],
        },
        { kind: 'heading', text: 'Typical workflow' },
        {
          kind: 'steps',
          items: [
            {
              title: 'Open Orbit from the left sidebar',
              detail: 'Enable `@harness-together/orbit` and click the **Orbit** icon in DSH’s left rail to enter the dispatch workspace.',
            },
            {
              title: 'Describe goals or @-target a harness',
              detail: 'Send plain instructions or type `@` to target a specific Harness, model combo, active thread, or workspace.',
            },
            {
              title: 'Tune routing & triggers anytime',
              detail: 'Customize per-duty model priority lists in the Routing view or add recurring schedules, alerts, and mail watchers.',
            },
          ],
        },
        {
          kind: 'callout',
          tone: 'tip',
          title: 'Automatic multi-Harness upgrade with Together',
          text: 'Orbit runs standalone with native DSH models and automatically upgrades via `togetherHost` / `togetherClient` when **Harness Together** is enabled, unlocking external Harnesses, model insights, and quota-aware routing.',
        },
      ],
    },
    'dsh-cc-switch': {
      tagline: 'Manage providers, account quotas, MCP, skills, and usage across 19 AI coding tools inside DSH',
      summary: 'Embeds a native **CC Switch** workspace and quick-switch popup sharing `~/.cc-switch/` (strict Schema v31 compatibility guard). Switch providers and official accounts, monitor live quotas, configure direct/proxy routing, and sync seamlessly with **Harness Together**.',
      badges: ['Experimental', '19 Apps Supported', 'Live Quotas & Routing', 'Powered by farion1231/cc-switch'],
      blocks: [
        { kind: 'heading', text: 'Key capabilities' },
        {
          kind: 'highlights',
          items: [
            {
              title: 'Quick switcher & full workspace',
              description: 'Switch providers and official logins across Codex, Claude Code, Antigravity, OpenCode, and 15 more tools directly inside DSH without tray automation.',
            },
            {
              title: 'Live subscription quotas & auth center',
              description: 'Track Antigravity, Codex, Claude, Copilot, and Kimi quotas with automatic refresh when switching accounts.',
            },
            {
              title: 'Seamless Together integration',
              description: 'Focuses on Harnesses enabled in Together, coordinates account-switch locks, and automatically refreshes model catalogs and channel multipliers.',
            },
            {
              title: 'Lean cross-platform distribution',
              description: 'Main package is ~700 KB; platform subpackages download only the size-optimized native helper matching your OS and CPU (macOS arm64/x64, Windows x64).',
            },
          ],
        },
        {
          kind: 'callout',
          tone: 'info',
          title: 'Open-source credits',
          text: 'Built on the open-source **farion1231/cc-switch** project (v4.0.52 · MIT License). Sincere thanks to original author **Jason Young** (`https://github.com/farion1231/cc-switch`) and contributors.',
        },
      ],
    },
    'dsh-intelligent-ui': {
      tagline: 'Read charts and use controls inside answers',
      summary: 'Render diagrams and interactive tools written by the model. Inline rendering requires no extra model.',
      badges: ['SVG', 'OpenUI', 'HTML'],
      blocks: [{ kind: 'steps', items: [
        { title: 'Guide external Harnesses', detail: 'Enabling Intelligent UI shares drawing instructions and available validation, preview and artifact tools through Together. Models can load the `intelligent-ui` skill on demand.' },
        { title: 'Supplement answers', detail: 'Automatic generation is off by default. Enable it to choose a model, presentation and initial view.' },
      ] }],
    },
    'dsh-side-chat': {
      tagline: 'Keep the main thread focused while exploring details in the right sidebar',
      summary: 'Mounts an **independent conversation thread** linked to your active session inside DSH’s official right sidebar. Ask follow-ups, review changes, or brainstorm in parallel while `main_session_records` pulls exact main-session excerpts on demand without bloating context.',
      badges: ['Official Sidebar UI', 'AI Progress Briefing', 'Lazy Record Retrieval', 'Multi-Harness Ready'],
      blocks: [
        { kind: 'heading', text: 'Key capabilities' },
        {
          kind: 'highlights',
          items: [
            {
              title: 'Native DSH session experience',
              description: 'Backed by standard DSH sessions so **Harness Together**, model switching, attachments, and composer plugins work out of the box.',
            },
            {
              title: 'AI briefings & follow-up chips',
              description: 'Automatically distills main-session progress into a concise **welcome briefing** plus clickable rounded follow-up suggestions.',
            },
            {
              title: 'On-demand main session lookup',
              description: 'Exposes `main_session_records` (`overview` / `list` / `search` / `read`) to fetch only the turns needed instead of dumping full history.',
            },
            {
              title: 'Thread switcher & zero-coupling sync',
              description: 'Switch between multiple side threads per main session; integrates with Together via `sideChatContext` v1 and also runs standalone.',
            },
          ],
        },
        { kind: 'heading', text: 'Typical workflow' },
        {
          kind: 'steps',
          items: [
            {
              title: 'Open from the right sidebar',
              detail: 'Click the **Side Chat** icon in DSH’s right rail to open a linked thread for the active conversation.',
            },
            {
              title: 'Pick a suggestion or ask freely',
              detail: 'Click an AI-generated follow-up chip or type any question to review code, inspect trade-offs, or clarify concepts.',
            },
            {
              title: 'Inspect main history on demand',
              detail: 'When extra context is needed, the assistant queries `main_session_records` cleanly without interrupting the main run.',
            },
          ],
        },
        {
          kind: 'callout',
          tone: 'tip',
          title: 'Configuration & scope',
          text: 'Customize the briefing model and context budget under Extensions → Side Chat → Settings. Side Chat defaults to explanation and review rather than unsolicited bulk edits.',
        },
      ],
    },
    'dsh-smart-titles': {
      tagline: 'One lightweight request for titles, searchable summaries, and monochrome icons',
      summary: 'Replaces the default session-title generator to produce a concise title, searchable description, and optional `24×24` monochrome SVG sidebar icon in a **single auxiliary LLM call**, including sessions routed to external Harnesses.',
      badges: ['3-in-1 Single Request', 'Optional SVG Icons', '3-Angle Rename Dialog', 'External Harness Aware'],
      blocks: [
        { kind: 'heading', text: 'Key capabilities' },
        {
          kind: 'highlights',
          items: [
            {
              title: 'Title, description & icon together',
              description: 'One request yields `title`, `description`, and a sanitized monochrome `<svg>` that adapts automatically to light and dark themes (`currentColor`).',
            },
            {
              title: 'Toggleable icons with lean prompts',
              description: 'Icons are enabled by default; turning them off automatically trims SVG instructions from the built-in prompt and hides sidebar icons immediately.',
            },
            {
              title: 'Multi-angle rename suggestions',
              description: 'Opening the rename dialog offers 3 distinct candidates (**topic / focus / takeaway**) with shared SVG previews and one-click regeneration.',
            },
            {
              title: 'Seamless external Harness coverage',
              description: 'Detects projected assistant output from Codex, Claude Code, or ZCode sessions automatically; disabling restores DSH’s built-in title provider.',
            },
          ],
        },
        { kind: 'heading', text: 'Key settings' },
        {
          kind: 'table',
          headers: ['Setting', 'Behavior'],
          rows: [
            ['Cadence (`cadence`)', 'Choose `first-prompt` (default) or `all-prompts`; changes apply immediately with no restart.'],
            ['Model selection', 'Auto-prefers lightweight `deepseek-*-flash` models or uses any configured DSH provider/model.'],
            ['Session icons (`includeIcon`)', 'Enabled by default; disabling keeps clean titles and hover descriptions while saving output tokens.'],
            ['Custom prompt preferences', 'Appended after the built-in rules to customize style, language, or domain conventions.'],
          ],
        },
        {
          kind: 'callout',
          tone: 'info',
          title: 'Note for external-Harness-only setups',
          text: 'Title generation uses DSH’s auxiliary LLM service. If you only run external Harnesses, configure at least one DSH native model under Settings → Models.',
        },
      ],
    },
    'dsh-goal-plus': {
      tagline: 'Yields to background jobs and verifies stop conditions with an independent agent',
      summary: 'Adds an independent **Goal Plus** autonomous mode (`/goal-plus` or `/增强目标`) alongside native `/goal`. Running background jobs automatically hold continuation without spending rounds, and an optional **hidden verifier subagent** (using DSH native or Together Harness models) checks your stop condition before closing.',
      badges: ['Job-Aware Yielding', 'Stop-Condition Verifier', 'Cross-Harness Judges', 'DSH 0.2.2 – 0.3.0'],
      blocks: [
        { kind: 'heading', text: 'Key capabilities' },
        {
          kind: 'highlights',
          items: [
            {
              title: 'Background-job aware scheduling',
              description: 'Holds automatically while same-session jobs are running without consuming rounds, and always yields priority to native job-settlement notices.',
            },
            {
              title: 'Independent stop-condition verifier',
              description: 'When a stop condition is configured, spawns a **hidden verifier subagent** on completion (or every round) that either passes or wakes the main session with concrete feedback.',
            },
            {
              title: 'DSH & Together verifier models',
              description: 'Pick any DSH native provider model or **Harness Together** engine (Codex, Claude Code, ZCode, etc.) plus reasoning effort directly in the dock.',
            },
            {
              title: 'Dedicated composer dock & history',
              description: 'Multi-line objective/condition editor, pause/resume/clear controls, manual verify trigger, optional persistent verifier context, and clickable verifier session logs.',
            },
          ],
        },
        { kind: 'heading', text: 'Command cheatsheet' },
        {
          kind: 'table',
          headers: ['Command', 'Action'],
          rows: [
            ['`/goal-plus <objective>`', 'Start or replace a Goal Plus objective (supports attachments).'],
            ['`/goal-plus condition <prompt>`', 'Set an independent stop-condition prompt (`clear` disables verification).'],
            ['`/goal-plus verify`', 'Trigger one stop-condition verification pass immediately.'],
            ['`/goal-plus pause` / `resume` / `clear`', 'Pause (leaving jobs running), resume, or clear the objective.'],
            ['`/goal-plus rounds <n>`', 'Adjust maximum automatic rounds (default `256`).'],
            ['`/goal-plus wait on|off` / `job-rounds on|off`', 'Toggle waiting for jobs and whether job-triggered turns count toward rounds (off by default).'],
          ],
        },
        {
          kind: 'callout',
          tone: 'tip',
          title: 'Coexistence with native `/goal` & automatic tool injection',
          text: 'Goal Plus stores snapshots separately and never alters native `/goal` state. Use one active goal mode per session; arming native `/goal` safely disarms Goal Plus while preserving your draft. Once enabled, Goal Plus automatically registers its tools into Together’s always-available bridge so external Harnesses and verifiers can invoke them immediately.',
        },
      ],
    },
    'dsh-style-plus': {
      tagline: 'Frosted & liquid glass materials, curated palettes, dynamic Together constellations, and modular Bento home',
      summary: 'Refines the visual architecture and desktop ergonomics of DeepSeek Harness: **Layered / Classic** window frames, **Solid / Frosted glass / Liquid glass** global materials, 7 curated colour cards (including the **Together constellation suite**), a modular Bento start-page dashboard, and left-rail event reminders.',
      badges: ['Frosted & Liquid Glass', 'Together Constellation Sync', 'Bento Start Dashboard', 'Rail Reminders & Search'],
      blocks: [
        { kind: 'heading', text: 'Key capabilities' },
        {
          kind: 'highlights',
          items: [
            {
              title: 'Global glass materials & layered frame',
              description: 'Switch between Solid, Frosted glass, and Liquid glass across conversations, sidebars, composer, and menus with O(1) viewport backdrop compositing for smooth long-thread scrolling.',
            },
            {
              title: 'Automatic Together visual suite',
              description: 'Detects **Harness Together** automatically to activate the indigo-violet Together palette, orbital constellation canvas, and live hero marks/ambient tints synced with your active engine.',
            },
            {
              title: 'Bento dashboard & full-text chat search',
              description: 'Start page cards surface 30-day token heatmaps, CNY/USD cost estimates, cross-harness model shares, and one-click `@` session references, alongside substring message-content search.',
            },
            {
              title: 'Left-rail reminders & notification API',
              description: 'A compact bell badge above the account icon aggregates unread completed chats and pending interactions (filtering out internal subagents) and exposes a unified reminder API.',
            },
          ],
        },
        { kind: 'heading', text: 'Settings overview' },
        {
          kind: 'table',
          headers: ['Tab', 'What you can customize'],
          rows: [
            ['`Theme`', 'Window layout (Layered / Classic), 7 colour cards + custom 4-seed palette, global material (Solid / Frosted / Liquid), and dynamic backdrop scope.'],
            ['`Home`', 'Bento dashboard templates, billing currency & custom rate rows, and recent-work quick references.'],
            ['`Sidebar & Window`', '4 sidebar header layouts, remembered right-sidebar width, recent-session retention, single-column process folding, and auto-hiding view tabs.'],
            ['`Motion & General`', 'Running-line aurora/relay animations, smooth scroll follow, workspace status dots, full-thread Markdown copy, and window bounds memory.'],
          ],
        },
        {
          kind: 'callout',
          tone: 'tip',
          title: 'Inline configuration & clean host fallback',
          text: 'Once `@harness-together/style-plus` is enabled, open **Extensions → Style Plus → Settings** to preview every visual option live. Colours and typography can follow the host independently at any time.',
        },
      ],
    },
    'dsh-rewind': {
      tagline: 'Recall and re-edit any sent message or pending steering turn without losing sidebar order, pins, or history',
      summary: 'Adds lossless message recall and re-editing to DeepSeek Harness and Harness Together: click rewind on any sent user message to load its text and attachments back into the composer, resend on the same Harness/model, and archive prior branches cleanly in a shadow vault.',
      badges: ['Message Rewind & Edit', 'Pending Steering Edit', 'Preserves Sidebar Order & Pins', 'Shadow Vault History'],
      blocks: [
        { kind: 'heading', text: 'Key capabilities' },
        {
          kind: 'highlights',
          items: [
            {
              title: 'One-click rewind for any sent message',
              description: 'Adds a rewind action to every sent user message, restoring its text, images, and file attachments to the composer while keeping the active Harness, model, and permission mode.',
            },
            {
              title: 'In-place pending steering edit & recall',
              description: 'Edit, remove, or send queued steering turns while idle or running, with automatic read-only protection when an external Harness has already accepted the turn.',
            },
            {
              title: 'Preserves sidebar order and pinned state',
              description: 'Places the rewound branch in the exact slot of the original thread (supporting both updated and manual sorting) and migrates pins without cluttering the archive list.',
            },
            {
              title: 'Shadow vault & version pager',
              description: 'Saves complete pre-rewind snapshots in an isolated vault; native DSH threads include a `< 1/N >` version pager and history family viewer in settings.',
            },
          ],
        },
        { kind: 'heading', text: 'Key settings' },
        {
          kind: 'table',
          headers: ['Setting', 'Description'],
          rows: [
            ['`Confirm before rewind`', 'Shows a lightweight confirmation capsule before entering edit mode.'],
            ['`Editing context view`', 'Choose whether later turns stay hidden, dimmed, or fully visible while re-editing.'],
            ['`Global rewind shortcut`', 'Record a keyboard shortcut to quickly rewind the latest user message.'],
            ['`Version vault`', 'Inspect and restore saved snapshots globally or per workspace.'],
          ],
        },
      ],
    },
    'dsh-remote-ssh': {
      tagline: 'First-class SSH remote execution, full-auto incremental sync, pure-remote editing, and live GPU/CPU monitoring',
      summary: 'Manage multiple SSH hosts right inside DeepSeek Harness: import from `~/.ssh/config` or add direct IP/key/encrypted-password hosts, bind workspaces in **hybrid full-auto sync** or **pure-remote** mode, monitor live GPU/CPU/memory and sync progress from the composer pill, run persistent detached remote jobs, and open integrated remote terminal & file tabs.',
      badges: ['Full-Auto Incremental Sync', 'Pure-Remote Edit & Search', 'Live GPU/CPU & Sync Pill', 'Remote Terminal & Files'],
      blocks: [
        { kind: 'heading', text: 'Key capabilities' },
        {
          kind: 'highlights',
          items: [
            {
              title: 'Host catalog & persistent OpenSSH ControlMaster pool',
              description: 'Import `~/.ssh/config` (including `Include`) or add managed hosts with key/agent/AES-256-GCM encrypted password and ProxyJump support. Persistent ControlMaster tunnels self-heal stale sockets and auto-detect OS/CPU/GPU hardware profiles.',
            },
            {
              title: 'Hybrid full-auto sync & pure-remote modes',
              description: 'Bind one workspace to multiple devices with per-device sync rules, rsync-style exclude patterns, and size caps: configured push directories auto-sync before every remote command with a live progress animation on the composer pill, or switch to pure-remote editing.',
            },
            {
              title: 'Unified path jail, persistent jobs & built-in terminal/files',
              description: 'Every tool, sync rule, remote terminal, and file view enforces a single remote/local path jail. Long training runs detached via `remote_spawn` survive DSH restarts, while right-sidebar tabs provide interactive SSH terminals and live-synced file editing.',
            },
            {
              title: 'Deep Harness Together integration',
              description: 'Automatically shares remote tools and per-workspace prompt context with external Harnesses, adapts approval rules to DSH permission modes, and resolves `remote://` file previews directly inside the DSH sidebar.',
            },
          ],
        },
        { kind: 'heading', text: 'Model tools overview' },
        {
          kind: 'table',
          headers: ['Group', 'Capabilities'],
          rows: [
            ['Hosts & bindings', '`remote_devices`, `remote_bind`, `remote_unbind` — inspect hosts and bind or unbind remote project roots.'],
            ['Exec & persistent jobs', '`remote_exec`, `remote_spawn`, `remote_jobs`, `remote_watch`, `remote_job_kill` — run commands and persist detached background jobs.'],
            ['Sync & transfers', '`remote_sync_rules`, `remote_upload`, `remote_download`, `remote_deliver` — manage auto-sync/exclude rules and unlimited streaming file transfers.'],
            ['Pure-remote FS', '`remote_ls`, `remote_read`, `remote_edit`, `remote_write`, `remote_grep`, `remote_glob` — browse, search, and edit inside the remote root jail.'],
          ],
        },
        {
          kind: 'callout',
          tone: 'tip',
          title: 'Zero noise when unbound & durable config',
          text: 'Once `@harness-together/remote-ssh` is enabled, open **Remote SSH** from the left rail or right-click any workspace to bind hosts. Heavy remote tools and prompt sections stay hidden on unbound projects, and your devices, encrypted credentials, and bindings persist cleanly across upgrades.',
        },
      ],
    },
  },
}

/** Return the localized rich-text documentation and illustrations for one curated extension. */
export function getExtensionIntro(name: Extension, locale: IntroLocale): ExtensionIntroDoc {
  const base = DOCS[locale][name]
  return {
    name,
    ...base,
    gallery: extensionIllustrations(name, locale),
  }
}
