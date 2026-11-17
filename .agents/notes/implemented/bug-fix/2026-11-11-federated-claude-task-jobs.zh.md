# Agent Note: 把 Claude 原生后台任务镜像进 DSH 任务列表

Status: implemented

[English](2026-11-11-federated-claude-task-jobs.md) | 中文

## 问题

Claude Code 自己会跑后台任务——`Bash` 与 `Monitor` 在 CLI 侧的长期任务，通过 `task_started`、`task_updated`、`task_notification`、`background_tasks_changed` 上报。`session-41cac269…` 里一段对话累积了 23 个。DSH 会话头部的任务列表一个都不显示：它渲染的是 `ctx.jobs` 的名单，而只有 DSH 自己的 producer 会注册，于是同一个会话里出现了两套互不相干的后台工作概念。

## 决定

每一次上报的任务运行注册为一个 `claude` 类型的 job，归属该 DSH 会话，标签用 CLI 自己给出的描述。镜像以任务 id 加 run id 为键：原生任务恢复时保留 id 但换新 run，同一次运行重复的帧不会重复列出。结算来自 `task_notification` 的状态，或在通知缺席时来自终态的 `task_updated` 补丁，并把 `completed`/`failed`/`stopped` 映射成登记表的结果。连接结束时，仍在运行的任务一律以 `killed` 结算。

在列表里停止即通过 `Query.stopTask` 请求 CLI 停掉对应任务，因此停止按钮作用于工作本身，而不只是隐藏一行。注册是尽力而为的：没有 job controller 的组合，或登记表拒绝该 owner 时，对话记录中的通知原样保留，只是不列出任务。

## 考虑过的替代方案

**由插件自己做一块面板列出原生任务。** 那会在 DSH 已有的后台工作界面之外再造一套，并白白失去按会话的名单、实时输出面板和停止控制。

**每条连接只注册一个 job。** 名单里只有一行，标签无法说明在跑哪个任务，停止也无法只针对一个任务。

**把每个任务帧都当成重新注册的机会。** 恢复的任务与重复的帧在 task id 上无法区分，重新注册会产生重复行。

## 影响

名单会把 DSH 自己的 job 与镜像来的混在一起，只能靠类型区分。镜像 job 携带 CLI 报告的名称与状态，但不通过 job 自己的输出环暴露任务输出，那部分仍留在对话记录的通知里。首个 DSH 轮次尚未接管时到达的任务帧同样会列出，因为镜像直接读连接的通知，而不是投影结果。

## 验证

`tests/claude-task-jobs.spec.ts` 覆盖：带 CLI 名称的注册、由通知和终态补丁两种结算、人工停止抵达 `stopTask`、连接结束结算剩余任务、以及没有登记表的路径。runtime、生命周期、投影与协议套件随之一并通过，另加类型检查和构建产物。
