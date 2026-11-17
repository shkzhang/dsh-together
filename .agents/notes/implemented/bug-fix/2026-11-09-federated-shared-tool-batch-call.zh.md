---
kind: bug-fix
date: 2026-11-09
status: implemented
---

# 共享 DSH 工具按「单次调用的批处理」执行

## 问题

凡是通过 DSH 工具注册表执行的共享工具，在两个外部 Harness 上都失败，而插件自有的桥接工具照常可用。同一配置下，一个 Claude Code 会话和一个 ZCode 会话报的都是：

```
Error: DSH tool failed: Tool batch execution failed <- Cannot read properties of undefined (reading 'map')
```

受影响的正好是经由注册表分派的那些：`dsh_job_run`（→ `bash`）、`dsh_tool_render_ui`、`dsh_tool_validate_dsh_ui`、`dsh_tool_read_page`、`dsh_goal_update`。`dsh_notes_read`、`dsh_notes_append`、`dsh_context_read`、`dsh_skill_read`、`dsh_open_file` 仍可用，因为它们在 runtime 里各有实现，从不进注册表。

## 原因

`executeDshTool()` 传的是「一次调用」的字段：

```ts
tools.execute({ callId, name, arguments, agent, signal })
```

而服务结算的是**整个批次**：它的 `execute(input)` 读 `input.calls` 并在其上 map。于是没有 `calls` 的输入在任何工具体执行前就失败了——`calls` 为 `undefined`，`undefined.map` 抛错，包出来的 `ToolBatchExecutionError` 只带包装层消息。真正的 `cause`（那个 `TypeError`）直到上一处「保留 cause 链」的修复才被报出来，也正是它让这次可诊断。

问题从来不在注册了哪些工具，而在调进注册表的那次输入。

## 决定

一次共享调用就是一个单元素批次：

- 请求为 `{ calls: [{ id, name, arguments }], agent, signal }`；
- 按 `callId` 从结算结果 `results[]` 里取回本次调用，批次乱序返回也能取对；
- 批次里没有本次调用的结果时如实报告，而不是编一个。

## 结果

`dsh_job_run` 与桥接的 `dsh_tool_*` 在 Claude Code 和 ZCode 上都能执行了。这些工具不再出现该错误文案；若被策略拒绝，原因现在能到达 Harness，而不是只剩一句包装消息。
