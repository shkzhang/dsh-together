# 外部回合的条件工具准入

日期：2026-12-04。基于 Together v0.1.7（008b61a），不包含选择器或团队开关 UI。

已核验的宿主 API 为 DSH 0.2.2-rc.5；有界集成测试使用该安装版本的真实 Tools/NativeToolExecutor/pipeline，不代表已验证现有 peer 范围内的所有版本。

当前原生条件工具要求同一 Agent 持有有效的准入集合。每个外部主/成员回合使用捕获的原生 provider/model/可选 reasoningEffort 解析一次，清单与会话绑定的普通执行共用该集合；不从外部成员配置填补原生选择。Tools 仍是可选服务：服务完全缺席时，主/成员普通 provider 回合继续运行，不公布或执行 registry 工具；稍后出现的服务也不能在该回合获得 registry 执行能力，包括 goal/job 代理，下一回合才可正常解析。服务存在但 resolve 缺失或损坏，以及条件异常、schema 或发布错误，均终止回合，不回退放行。Codex 计划退出提示仅在该工具获准且已在当前回合实际发布后注入。

私有 IPC 信封携带 sessionId、唯一 turnId 和 MCP 启动来源，每次调用固定目录与标识，Host 所有分支先拒绝缺失、外来或过期标识。这些字段用于归属识别，不是授权令牌。全局 --sessions-root 连接不能证明调用者归属，因此不列出且拒绝四项团队任务工具；其他静态调用保留无 toolSet 执行语义，非 Team 条件工具仍拒绝，无条件工具保持原行为。受管 --handoff/--session 连接使用捕获的回合准入，保留原生 Agent、signal、driver 上下文及执行/guard/审批管道。

关闭回合时停止新请求，等待已受理请求结算后再释放，包括仍在读取请求文件的调用；正常关闭不得让已受理的信封失效，signal 中断与跨回合拒绝仍然生效。仅释放一次，只删除自己的回合清单。保留 0.1.7 成功与失败的结构化 content、meta、持久 receipt 和原生任务投影。

Vitest 入口 tests/conditional-tool-admission.spec.ts 与有界离线 node:test 入口共用同一组可移植测试模块。当前原生 Tools/NativeToolExecutor/pipeline 执行合成探针；从本树提取五个真实 Runtime 方法以及主/成员实际准入调用表达式。receipt 测试使用未改的生产 writer、reader、mapper，真实 MCP 子进程和逐会话 snapshotEvents 事件夹具。成功与失败的结构化输出经过文本 marker 和磁盘冷读仍保留，其他会话、回合及展示 owner 不能消费别人的 receipt。周边 Agent/会话事件/settings/systemPrompt 服务是夹具，不代表完整原生平台。已有 provider 夹具显式补充原生选择和私有请求信封，仅有意挂载的小型 Tools 替身自行实现 resolve；公共夹具不创建原本缺席的服务、不修补损坏的服务，保留原有无 Tools 回合断言。

离线 esbuild 复用 0.1.7 的构建参数及版本 define，不执行会删除 lib 的原脚本和声明链；Client JS/map 与未改提交比较，不预期有 Client 差异。测试夹具直接导入 NativeToolExecutor，因此 package.json 与 pnpm importer 仅补充 devDependency link ../../packages/core/tool-executor-native，路径依据当前包 manifest 的 repository.directory；运行依赖与 peer 不变。完整宿主工作区 Vitest/typecheck、安装、live 模型及新版基线运行验收仍需正常环境，不能由有界检查或补充依赖声明推出。不下载或安装依赖，不改权限、原生 DSH、安装插件或 profile。
