# Agent Note: Federated Harness 路由 ZCode 轮次

Status: implemented

[English](2026-09-17-federated-harness-zcode.md) | 中文

## 问题

Bundle 此前只在 Codex 与 Claude Code 之间路由轮次。ZCode（Z.ai 的 GLM harness）没有 ACP 面，也没有独立的 CLI 分发渠道：agent 核心（`zcode.cjs`，桌面应用 3.12.3 内的 CLI 0.16.5）随安装的应用一起发布，公开文档只描述桌面产品。第三个适配器必须选一个已安装产品实际维持、且不依赖公开协议的契约。

## 方案

> 2026-09-18 更新：适配器已改为驱动产品的 `app-server --stdio` 协议，不再使用 headless 一次性模式；以下同时记录两份契约。同日的后续改动把整个投影迁到协议的实时通知上——见 [ZCode 实时投影](2026-09-18-federated-harness-zcode-live-events.zh.md)。

适配器现在直接说 ZCode Protocol：一个长驻的 `app-server --stdio` 进程（与桌面端驱动的相同）服务所有会话。线格式是无 JSON-RPC 壳的按行 JSON——请求 `{id, method, params}`、响应 `{id, result}`、裸 `{method, params}` 通知，以及必须回显其字符串 id 的服务端→客户端请求。一个轮次是 `session/create`（或 `session/resume`）→ `session/subscribe {deliveryKind: "desktop-continuous"}` → `session/send`；assistant 文本经 `session/event` 的 `model.streaming` 增量流式到达，权限询问以 `interaction/requestPermission` 服务端请求到达并以 `{decision: "allow"|"deny", reason?}` 应答（桌面 UI 内部使用的选项对象形状会被 strict schema 拒绝），结构化提问走 `interaction/requestUserInput`，`turn.completed` 落定轮次。选中的模型作为 `modelSelection {providerId, modelId, options.reasoningLevel}` 随 `session/send` 发送，因此选择器的行——包括个人 provider——按轮生效。持久投影仍从 CLI 数据库按 binding cursor 之后的会话时间线读取，落定响应作为回退。`session/send` 拒绝向运行中的轮次注入第二个提示词（-32010），因此 steering 保持关闭。

最初的 headless 契约留档：每轮一个 `--prompt --json` 进程，提示词、权限模式、恢复身份与附加图片都走 argv。它仍可用，但不流式、也不应答任何权限询问——正是这两个限制促成了协议迁移。

第一版驱动 CLI 自带的 headless 模式，每个被路由的轮次一个进程。该轮的提示词、权限模式（`build`/`edit`/`plan`/`yolo`）、恢复身份与附加图片都通过 argv 传递；进程在轮次结束时以 JSON 打印落定结果（`sessionId`、`turnId`、`response`、汇总 `usage`）。由于运行期间不流式输出，provider 从 CLI 自身的 SQLite 数据库（`~/.zcode/cli/db/db.sqlite`，WAL，只读）读取该会话持久化的时间线——从上一个已投影行之后开始——并把 assistant 的 `text`、`reasoning`、`tool` part 映射为 Codex 与 Claude 适配器发出的同一组 `HarnessEvent`；数据库不可读时只投影落定的响应文本。binding 记录原生 `sess_…` id 与时间线 cursor，后续轮次用 `--resume` 恢复并从 cursor 追赶。

## 决策细节

- **注册跟随已安装产品。** `zcode.enabled` 控制配置行，但注册前会探测 agent 核心（配置 `binary`，其次 `GLM_BINARY_PATH`，再是标准应用安装位置）。未命中时记录一条警告并让 ZCode 保持不可选，而不是拖垮路由器服务的每一个 Session；显式配置的 `binary` 不存在仍在加载期失败，因为那是自包含的错误配置。
- **权限以拒绝收场。** headless CLI 没有权限客户端：`build` 模式下每个会改动的工具都在 ZCode 内部被自动拒绝（"No permission client configured"），不会阻塞也不会询问。因此映射从不放宽 DSH 旋钮——`plan` 映射 `plan`，完全信任映射 `yolo`，`workspace-write` 只有当 Session 自己已经答复审批（`never` 策略或 auto-approve 预设）时才到 `edit`；所有需要询问的 Session 都运行 `build` 并得到模型自己的拒绝文本。审批无法在轮次中途往返 DSH；这是被记录的限制，不是静默的。
- **模型选择保持账号级。** `--model` 不是 headless 参数，`--settings` 覆盖也无效，因此 provider 运行已登录账号的默认模型。为 ZCode 路由选择的模型会随选择记录并在 Host 日志中给出警告；能力表把 `per-session-model` 标为不可用。
- **模型目录来自产品自身的缓存。** `zcode-builtin.json`（桌面应用刷新的端点注册表）给出每个内置套餐 provider 的模型（`providerRules[].config.builtinModelIds`），套餐认证缓存（`coding-plan-cache.json`）说明账号能用哪些套餐，provider family 的选择状态（`setting.json` 的 `modelProviderFamilySelectedKeys`）说明选择器选了哪个套餐，`provider_config.json` 带着个人 provider 的模型顺序。`listModels()` 只读这些字段——个人配置文件里有凭据，其读取器保持字段白名单、绝不触碰 `access` 条目——并先产出套餐行，再产出带限定 id（`sub2api/glm-5.3`）的个人行，使套餐与个人 provider 同时提供的模型保持两行可区分。思考档位来自注册表的 `providerSiteRules`（`optionSpecs.reasoningLevel.values`，按小写正则匹配），因此每行都带产品自身会提供的档位。账号可用但未选中的套餐不进列表：否则可用 start 套餐的 GLM-5.2/GLM-5-Turbo 会漏进个人版账号。
- **steering 缺席是构造性的。** headless 进程不接收同轮输入，provider 不注册 steering sink，runtime 的 inbox 回退把该消息作为独立轮次运行。
- **逐步 usage 的时序。** 运行过工具的 step 在其 `step-finish` token 出现前就刷出了文本，因此该 assistant 组不携带 usage；最终 JSON 的轮次汇总 usage 只在没有 step 自报时挂到最后一条 assistant 事件上。

## 备选方案

**CLI 的 `app-server` JSON-RPC 协议。** 桌面应用自己就用 `app-server --stdio` 拉起核心，该协议承载了整个产品——流式 item、`permissionRequested`、模式。但它没有文档、对外没有版本承诺，接入就要锁定一个应用可以随时静默改变的内部线格式。headless 参数（`--prompt --json --resume --mode --attach`）才是 CLI 真正提供给脚本的契约（它甚至保留了 legacy headless-launcher 兼容参数），因此适配器选择这个更像被支持的面，并从落定结果与产品自身的数据库读取事实，而不是说内部协议。

**只投影最终 JSON。** 每轮一条 assistant 消息可以永远工作，但看不到工具活动，而那正是编码轮次的主要内容。时间线读取因此设计为尽力而为：每条失败路径都退化为最终 JSON 投影，而不是让轮次失败。

**等待 ACP。** 该产品内没有任何 ACP 字符串，文档也没有描述编程接口；押注一个假设中的未来协议会让这个 harness 今天不可达。

## 风险

- **兼容性跟随已安装应用。** 应用更新若改变 headless 参数、结果 JSON 或会话数据库，适配器即失效；`zcode.binary` 可固定一份副本以避免漂移，README 把重新验证记为升级成本。
- **时间线 schema 是推断的，不是规格。** 未知的 part kind 被跳过而不是拒绝，cursor 是行 id，因此 schema 变化的代价是丢失增强，永远不会是轮次失败。
- **共享凭据与数据库。** provider 读取桌面应用通过 WAL 写入的同一数据库，并依赖用户共享的 ZCode 登录；两者都在 README 中声明为产品所有、适配器只读不写的面。
