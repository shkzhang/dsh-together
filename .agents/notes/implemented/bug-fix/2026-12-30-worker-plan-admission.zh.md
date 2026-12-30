# 选择工作引擎前检查规划能力

已实施 · [English](2026-12-30-worker-plan-admission.md) | 中文

选中的模式记录请求意图，不代表引擎能执行约束。ACP 可以上报任务清单，却不一定能限制智能体的操作。接受 ACP 规划请求会把会话切到首轮即失败的模式。若改用普通模式重试，只读任务就可能产生写入。

Together 声明 `worker-plan`，在切换前检查已注册适配器的 `plan` 能力。只有原生支持或桥接支持才可用。原生 DSH 工作会话还需要智能体的计划模式服务。即使调用方绕过选择接口，ACP 也会分别报告规划请求和编辑历史轮次两类错误。

`tests/loader-composition.spec.ts` 通过公开服务检查全部内置适配器。`tests/runtime.spec.ts` 检查选择与控制器状态，`tests/acp-provider.spec.ts` 检查被拒绝的请求不会启动 ACP。
