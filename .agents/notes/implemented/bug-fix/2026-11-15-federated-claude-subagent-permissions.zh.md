# Agent Note: Claude 子代理权限回调不进入父会话记录

Status: implemented

[English](2026-11-15-federated-claude-subagent-permissions.md) | 中文

## 问题

Claude 权限回调以 `details.agentID` 标识子代理，SDK 消息则以 `parent_tool_use_id` 标识其侧链。把每个权限请求都登记为父会话工具调用，会让子代理调用在父会话中无法结算：映射器把它们的结果送到了侧链。即使 Claude 已成功执行工具，投影器仍会扣住后续父会话输出，直到停滞检测器补记失败。

## 决策

只有不带 `agentID` 的权限回调才标记并发送父会话 `tool-started`。子代理请求仍获取当前回合，并使用其审批、提问和取消服务。其原生消息保留为侧链事件，父 `Agent` 调用只等待自己的结果。无论权限回调先于还是晚于子代理消息到达，都遵循同一规则。

[SDK 版本锁定](2026-11-08-federated-claude-permission-channel.zh.md)、[提问桥](2026-11-09-federated-claude-askquestion-bridge.zh.md)和[连接生命周期](2026-11-11-federated-claude-background-lifetime.zh.md)继续分别承担各自的职责。

## 考虑过的替代方案

**增加停滞超时。** 侧链结果始终不会回答伪造的父会话调用，更长的超时只会延长阻塞。

**跳过子代理审批。** 事件归属不授予执行权限。删除审批会改变用户的权限策略，却没有修复结果配对。

## 影响

子代理工具不会成为独立的父会话工具卡，其侧链活动仍交给已有消费者。权限模式、问题答案、拒绝和取消语义保持不变。本次源码修改不会改写既有会话，也不会修复已加载的投影器。

## 验证

`tests/claude-session-lifecycle.spec.ts` 以内存 SDK 传输连接真实 provider 回调、SDK 读取器、映射器与投影器。两种回调与消息顺序均不留下未结的父会话调用，保留侧链结果，且不使用计时器即可发布父会话回答。组装的 Session 通过严格 catalog 重放及对话快照。其他用例保留批准、拒绝、普通与 bypass 模式下的提问及权限取消行为。这些是离线检查，不是部署后的界面验收。
