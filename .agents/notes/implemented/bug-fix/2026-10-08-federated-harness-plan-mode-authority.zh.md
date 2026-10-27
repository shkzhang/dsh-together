# Agent Note：日志中的计划状态是协作模式的唯一权威

状态：已实施

[English](2026-10-08-federated-harness-plan-mode-authority.md) | 中文

## 原因

会话的协作模式有两个互不相通的写入方。Harness 座位写 sidecar 与记忆选择，而原生 `/plan` 命令和计划评审只写 `plan/mode` 事件，因此通过自带 chip 退出计划后座位与路由仍停留在计划。选择器在每次选模型时都重发会话当前模式，因为打开卡片时把预览播种成了已提交路由；叠加记忆选择规则后，继承来的计划模式会把自己反复固化为新会话默认。ZCode 只在 `session/create` 上传权限模式，续接的会话一直保留创建时的模式，座位退出了计划、产品侧却仍以计划运行。投影与 fork 继承把未命名模式的命令折叠成 `default`，与 runtime 自身保留当前模式的规则相矛盾。

## 决策

会话日志是权威，sidecar 是它的路由缓存。任意 Harness 上的计划选择都驱动 DSH 计划服务，自带计划 UI 因此对外部产品同样生效；活跃的 `plan/mode` 追加通过 `session/event` 回写 sidecar，pre-step 对最新日志状态的反向扫描则修复上次运行在旧 Host 上的会话。两个方向都把切换视为显式用户选择并更新记忆默认。选择器打开卡片时不再播种预览：只有用户在本次交互中点过 Default 或 Plan，模式才随提交发送；由于 `default` 与 `plan` 是封闭词表，`/harness` 文法把模式视为可省略，模型可以直接跟在 Harness 后。ZCode 在每个续接轮次通过 `session/setMode` 重述模式，与 Codex 轮次重述沙箱与审批策略的方式一致。投影与 fork 继承在命令未命名模式时保留当前模式，并折叠 `plan/mode` 事件；投影 `stateVersion` 升至 3，使缓存折叠重新物化。

## 验证

单元测试覆盖两个解析器的位移文法、投影与 fork 继承的模式保留及 `plan/mode` 折叠、外部计划选择驱动控制器、live 与 pre-step 两条对账路径写入 sidecar 与设置，以及续接 ZCode 轮次经 `session/setMode` 重述 default 与 plan。全量测试、typecheck 与构建通过；双语 README 与本笔记记录了这些语义。
