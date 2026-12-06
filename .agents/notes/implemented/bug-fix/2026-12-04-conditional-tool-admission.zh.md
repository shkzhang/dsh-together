# Agent Note: 外部回合的条件工具准入

Status: implemented

## Problem

原生条件工具需要 Agent 持有准入集合，仅发现 schema 不能授权外部调用。静态全局 MCP 指针也不能确定哪个会话拥有团队任务访问权。IPC 审批 ID 不一定等于外部 Harness 投影的调用 ID，因此仅从 Session 查找参数可能遗漏实际操作。

## Decision

每个外部主/成员回合使用捕获的原生 provider/model/可选 reasoningEffort 解析一次，清单与会话绑定的普通执行共享该集合，绝不使用外部成员配置代替原生选择。Tools 是可选服务：服务或 resolve API 缺席时禁用注册表共享，包括 goal/job 代理，但普通 provider 回合与独立桥接读取仍可用。存在但损坏的 API、条件异常、schema 或发布错误会终止回合。Codex 计划退出提示要求该工具在本回合实际发布。

完整支持基线为 DSH 0.2.2-rc.5 和 Cordis 4.1.0。可选 Tools peer 保留旧版范围用于受限降级，不保证整个旧宿主的安装兼容。准入归属比较 Cordis 公开的原始服务身份，不比较随调用者变化的代理。服务被移除或替换后不能复用已有准入，也不能在回合中途新增注册表权限。

IPC 每次调用固定 sessionId、唯一 turnId、启动来源和目录；这些字段用于请求归属，不是授权令牌。Host 每个分支均拒绝外来或过期标识。全局 --sessions-root 连接不列出且拒绝四项团队任务工具；其他静态调用保留原生无 toolSet 语义：条件工具仍拒绝，无条件工具仍走正常管道。受管 --handoff/--session 调用使用捕获的集合、Agent、signal 和 driver 上下文。

共享注册表执行通过 AsyncLocalStorage 传递精确参数；审查器仅在 Session、注册工具名与原生调用 ID 全部相同时读取，嵌套调用和并发会话保持隔离。工具是否执行仍由原生执行器与 ApprovalService 决定。审批审计保留实际操作，不捏造 Session 工具调用事件。

关闭时停止新请求，排空已受理 IPC，仅释放一次集合且只移除自己的清单；取消信号仍拒绝执行。MCP 测试清理等待子进程 close，必要时升级终止信号，并在删除临时文件前结算在途 RPC 的计时器。原生笔记调用也在返回前等待自己启动的活动会话写入。成功/失败的结构化 content、meta、receipt 及原生任务投影保持不变。

## Alternatives considered

不从旧注册表内部结构猜测准入，不静默以无集合方式执行条件工具。受限降级舍弃注册表共享，而不是放宽权限。不信任全局活动会话指针作为团队归属依据，不比较临时 Cordis 代理，不插入伪造的工具调用事件来恢复审批参数。

## Verification

条件工具套件使用真实已发布的 Tools、NativeToolExecutor、ApprovalService、Session 和 MCP 子进程，覆盖审批结果、模型审查参数与超时、driver 归属、过期 IPC、服务替换及结构化 receipt。完整 Runtime 主/成员入口重叠运行两个回合，覆盖失败、取消、在途排空和无 Tools 场景。旧版兼容用例加载已发布的 Tools 0.2.0-rc.2 包并确认注册表分发次数为零。独立测试进程使用各自临时目录并等待子进程退出。

类型检查、完整插件 Vitest 套件、Host/Client 构建及基于官方 0.2.2-rc.5 SDK 的 Host 产物导入属于本地验证。源码测试按 AGENTS.md 从参考仓库根目录运行。TOGETHER_NATIVE_SDK_ROOT 可选择隔离的已发布 SDK；TOGETHER_LEGACY_TOOLS_ROOT 指向解压的旧版包，未设置时明确跳过该独立兼容用例。不需要修改或构建参考宿主源码。真实模型、其他操作系统及 Desktop 激活属于单独验收证据。
