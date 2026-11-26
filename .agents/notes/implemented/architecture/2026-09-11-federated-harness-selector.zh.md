# Agent Note: 联邦 Harness 选择器

Status: implemented

[English](2026-09-11-federated-harness-selector.md) | 中文

## 问题

第一版联邦运行时只能通过 `/harness` 命令切换，因此当下一轮要交给 Codex 或 Claude Code 时，composer 的模型座位仍然只显示 DSH 模型。

## 决策

插件发布 `federatedHarness` Session projection，携带所选 Harness、模式和提供方元数据。浏览器端以更低优先级 shadow `conversation.input.model`，渲染一个 DSH 风格的选择器：顶部是带品牌标识的 Harness 按钮，右侧是 Default/Plan 切换，下方是所选 Harness 的模型行，每行显示自己的品牌标识、展示名、滑块当前指向的强度名称，以及覆盖该模型公布思考强度档位的内联滑块。Harness 与模式按钮只改变本地预览。点击模型行会提交预览中的 Harness、模式与模型；释放或确认某行的思考强度滑块会同时提交预览中的 Harness、模式、模型与强度；关闭卡片或按 Escape 会丢弃预览。DSH 模型行继续通过共用的 `modelDirectories` 服务提交；外部行通过 Session command Remote 提交 `/harness <harness> <mode> <model> <effort>`。命令和 UI 因此使用同一套持久命令词汇与 projection 流。

使用 `@native` 可清除显式外部模型或思考强度覆盖。Host 的 Remote 命名空间 `federatedHarnessModels` 按需解析外部目录：Codex 行来自 app server 的 `model/list`，Claude 行来自 Agent SDK 的 `supportedModels()`，因此每行都带有该模型公布的思考强度档位。目录缓存五分钟，`modelProbeWarmup` 在加载时探测一次，探测失败则回退到配置行。目录不写入 Session 日志，因为它属于环境数据而不是会话事实。
客户端先解开每次 Remote 应答的传输信封（`{ ok, value }`），再读取 Host 侧的业务结果。把外层对象当作业务结果读取会让模型列表恒为空，而每一层都报告成功；单元测试覆盖不到这种情形，因为两端各自都是正确的。
只有当路由发生变化、或目标产品尚无原生会话，且 Session 里确实已有可传递的对话时才写入交接文档：空 Session 的第一条消息就是普通转发。路由变化会写入一个持久标记，由完成的一轮清除，因此中途经停 DSH 再切回时会重新交接。其余每一轮都直接转发用户自己的文本与随附图片，产品自己的历史承载对话，sidecar 也保持精简。图片从附件服务读取，并编码为各产品原生的图片输入。
切换到另一个外部 Harness 时，选择目标提供方的 `defaultModel`；未配置默认值时选择其首个配置模型，因此模型 id 不会在产品之间串用。

原生 DSH 对话可能已有回复，却没有联邦侧车。这时选择器和发送路由都从会话日志恢复：显式 `/harness` 选择优先于回复来源，两者都优先于跨会话默认值。原生模型仍由宿主模型目录管理。

## 后果

Web 选择器会随当前 Harness 变化，同时保留提供方的原生执行方式。单独预览 Harness 或模式不会改变 Session 选择；模型行或思考强度手势才是提交动作。现有 DSH 模型选择仍由标准模型目录和 `model/selection` 事件负责。插件不新增核心 Session 事件，也不复制原生 Harness 的设置、Skills、MCP server 或凭据。

## 验证

插件 typecheck、126 个 Vitest 用例以及浏览器/Host Bundle 构建均通过。一次认证的 HTTP Remote 调用解析出 14 个 Codex 原生模型与 5 个 Claude Code 模型及其思考强度；生成的 `lib/client.js` 使用 DSH `window.__ModuleLoader__.load` 包装，包清单同时声明 `dsh.bundle` 与 `dsh.client`。此处记录的浏览器探针早于上文预览语义：它观察到在 DSH 与 Codex 页签上，对未选中的行做一次滑块手势会同时选中该模型与其最高档位，今天仍然如此。预览规则本身——打开的座位只显示待定的 Harness 与模式、关闭它不提交任何东西——由 `tests/decisions.spec.ts` 中的座位判定覆盖，尚未在浏览器中重新观察。
