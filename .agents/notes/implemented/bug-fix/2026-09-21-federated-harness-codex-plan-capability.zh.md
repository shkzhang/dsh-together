# Agent Note：Codex plan 轮次声明 experimental app-server 能力

Status: implemented

[English](2026-09-21-federated-harness-codex-plan-capability.md) | 中文

## 问题

Codex 适配器会在 plan 轮次发送 `collaborationMode`，但受管 app-server 协议和模型探针都以 `experimentalApi: false` 初始化 Codex。app-server 会在模型执行前拒绝该轮次，并报 `turn/start.collaborationMode requires experimentalApi capability`。

## 决定

适配器维护一个统一的 `CODEX_CLIENT_CAPABILITIES`，其中 `experimentalApi: true`、`requestAttestation: false`。受管轮次协议和模型目录探针都使用这份值，因此 plan 轮次与模型探测协商同一组客户端能力。plan 模式保留原生 `collaborationMode` 请求，不静默删除它。

## Alternatives considered

**删除 plan 轮次的 `collaborationMode`。** 这会避开协议拒绝，却把用户选择的原生 plan 轮次变成普通轮次，使 DSH 的模式选择失去原本含义。

**只在 plan 轮次声明该能力。** 这会让初始化依赖后续轮次模式，并让模型探针走不同的握手路径。使用一份共享值可以保持两个 app-server 入口一致。

## Consequences

Codex plan 轮次会通过 app-server 的能力检查，并执行原生 collaboration mode。忽略该 experimental capability 的宿主仍保持已有的非 plan 行为；适配器不添加掩盖协议不匹配的回退。

## Verification

`tests/codex-protocol.spec.ts` 固定初始化能力与已有的 plan 轮次请求。修改后，插件类型检查以及 Codex、remote-bridge、ZCode 重点测试均通过。

