# Agent Note: Federated Harness 以实时事件驱动 ZCode 轮次

Status: implemented

[English](2026-09-18-federated-harness-zcode-live-events.md) | 中文

## 问题

app-server 迁移后，ZCode 适配器仍从两个来源投影轮次：运行期间的 `model.streaming` 文本增量与权限询问触发的工具行，加上 `turn.completed` 时的整段 SQLite 时间线。录制会话（`--Users-skzhang-dsh-workspace--/session-224626c6…`）复现出三个症状：

1. **转写在第一个工具调用后停滞，轮次结束时一次性倾泻。** 日志里只有一条实时 `tool/call`（由权限桥发布），随后 60+ 个事件共享同一毫秒时间戳——后续所有 step、工具卡与结果同时到达。权限询问之外的工具活动完全没有实时来源。
2. **每个副作用都问，而且问两遍。** workspace-write Session 映射到产品的 `build` 模式，每个会改动的工具都要询问；DSH 审批链 0.6–1.6 秒才应答（auto-approve reviewer 跑一次模型调用），app server 恰好在 1 秒后重发询问，一轮 27 次询问耗掉约 30 秒纯往返。
3. **工具卡渲染成未知工具。** ZCode 原生名（`Bash`、`Write`、`Edit`、`glob`）被直接透传，而 Codex 适配器把调用重命名到 DSH 自己的 `bash`/`write`/`edit` 卡片——客户端真正按键渲染的呈现层。

## 方案

改由产品自身渲染所依赖的 `session/event` 通知驱动整个轮次，事件到达后不再重放时间线。事件词汇来自 app bundle 自带的 zod schema（`zcodeSessionEventSchema` 及其 payload 联合），并经实机探测验证：`model.streaming` 携带 `text_delta`、`reasoning_delta` 与 `tool_call`（带完整解析后的 input），`tool.updated` 携带 `scheduled`/`started`/`progress`/`result`/`error`（result 带展示输出、耗时与命令退出码），`turn.failed` 与 `turn.completed` 一样是落定信号。

- **实时投影。** `ZcodeLiveTurn` 按轮折叠事件流：文本与推理增量发布瞬态 `assistant-delta`（推理与 Codex 摘要一样以实时文本流出）；一条模型消息在其工具排期、下一条消息开始或落定时沉淀为 `assistant` 事件；`tool_call` 与 `tool.updated scheduled` 发布 `tool-started`（按 call id 去重——两个来源都会通报同一调用，流式那份先到且带完整 input）；`tool.updated result/error` 发布 `tool-completed`，带产品自己的输出与 `durationMs`/`exitCode` 元数据。轮次汇总 usage 挂在最后一条 assistant 事件上。
- **落定。** `turn.completed` 沉淀尾部消息并落定轮次；非 `success` 的 `resultType` 抛错（`error_*`）或报告 `interrupted`（`cancelled`）；`turn.failed` 发布已流出的部分叙述文本并以产品自己的错误拒绝——此前失败的轮次会挂起直到中止，因为只有 `turn.completed` 会落定。
- **时间线重放降级为回退。** 没有任何实时事实到达时（订阅竞态、旧版核心），落定投影照旧重放 SQLite 时间线。实时事件到达时仍读一次时间线——只为推进 binding cursor，让后续的回退轮次不会重复发出转写已有的内容。
- **workspace-write 运行在 `edit` 模式。** 探测显示 `edit` 下 Write/Edit/Bash/Read 全部不询问——包括工作区外的写入——而网络命令（`curl`）仍会询问；`build` 对每个副作用都问。`zcodePermissionModeFor` 因此把 workspace-write 映射到 `edit`（DSH 旋钮本就允许工作区写入；剩余询问仍桥接到 DSH 审批链），read-only Session 保持 `build` 使每次写入都是 DSH 的决定，显式完全信任才到 `yolo`。
- **重问折叠进进行中的决定。** 客户端按 call id 记录进行中的权限 Promise：app server 的 1 秒重问直接复用在途决定，不再第二次走审批链。以故意放慢到 1.5 秒的审批做 e2e：一次 `approve()` 调用、一次允许，两个服务端请求都拿到应答。
- **工具呈现映射到 DSH 卡片。** `zcodeToolDisplay` 将 `Bash`→`bash`（`command`/`description`/`workdir`）、`Read`→`read`、`Write`→`write`、`Edit`→`edit`（diff 卡从 `file_path`/`old_string`/`new_string` 推导 hunk）、`Glob`/`Grep`→搜索行、`WebFetch`→`web_fetch`、`WebSearch`→`web_search`（`query` 变 `queries`）、`TodoWrite`→`todo_write`；未知与 MCP 工具按原名透传。实时路径、权限桥与时间线回退都经它呈现。

## 决策细节

- **流式文本到达即为权威。** 落定时，尾部已流出的消息直接作为最终 assistant 事件发布，即使 `turn.completed` 也带组装好的 `response`——两者是同一段文本，再发 response 会重复消息。response 只在没有任何流式输出时发布，这同时把轮次标记为已实时工作，时间线重放保持关闭。
- **沉淀内容里推理在文本之前**，与时间线投影的 part 顺序一致；实时层两者都作为文本块流出，因为 DSH 的实时帧面目前就以文本渲染推理。
- **不写持久权限更新。** 协议的 `permissionUpdates`（`addRules`、`behavior: "allow"`）能通过向用户自己的 ZCode 权限库写入项目级规则来消除重复询问——DSH 的决定会泄漏到比 Session 寿命更长的产品状态。`edit` 模式加重问折叠在不泄漏的前提下消除了询问量。
- **忽略 `tool.updated progress`。** 其 stdout/stderr 尾巴需要 DSH 工具卡并不暴露的实时输出面；落定结果已带完整输出。

## 备选方案

**保留时间线重放、只修时序。** 重放在结构上就是落定时机的：SQLite 行随 part 关闭才提交，按事件反复重读只会与写者竞速，且通知已携带全部信息。

**加快应答而非折叠重问。** 审批链的延迟来自 reviewer 的模型调用——不是适配器能限定的。折叠让正确性与该延迟无关。

**用 `permissionUpdates` 做会话级始终允许。** 消除询问最快，因上述持久化泄漏被否；产品的 `allow_project` 选项写入同一个库。

## 风险

- **通知词汇来自 bundle 反解。** 未知的 `session/event` 类型被跳过，新版本 app 不产生成本；`tool.updated` 或 `model.streaming` payload 改名会降级到时间线回退而非拖垮轮次。已针对 CLI 0.16.5（桌面 3.12.3）重读 bundle schema，所有形状经实机探测与用 Sub2API provider 的 `deepseek-v4.1-flash` 对真实 app-server 的脚本化 e2e 验证。
- **`edit` 模式在一个维度上宽于 DSH 沙箱。** 产品在 `edit` 模式下对文件写入不画工作区边界（已验证：写 home 目录也不询问），而 DSH 自己的 workspace-write 沙箱会拦工作区外路径。DSH 旋钮管的是询问，不是产品的文件系统上限；未来若有按作用域限制写入的产品模式即可收口。
