# 将审批服务错误返回给发起请求的工具

已实现 · [English](2026-12-30-return-review-errors.md) | 中文

ACP 请求可能在 `reject_once` 后立即结束。此时投递给 DSH 下一步的通知要等新输入到来才能送达。拒绝策略下若审查服务失败，审批请求通过本次调用的回调把错误交给适配器。工具仍被拒绝。Agent 只收到安全诊断，端点详情留在审计记录中。正常的审查裁决或人工拒绝不是服务故障。

Claude Code 和 ZCode 支持拒绝原因。Codex 可在本轮追加输入，但审批响应不能等待这次 RPC。ACP 只接受选项 ID，Together 记录工具错误，在 `end_turn` 时最多向原会话、原 DSH 回合补送一次诊断，不附带命令。再次失败不会形成循环，取消或拒绝不会重启请求。

原生 CLI 拒绝后可能不再发送完成事件，因此适配器立即为可见的工具调用记录失败结果。迟到的同一调用结果不能覆盖诊断。若 CLI 没有返回助手正文，投影器接受已记录的非空审批服务错误。普通空回复和未结束的工具调用仍会触发校验错误。

`tests/loader-composition.spec.ts` 验证请求隔离和审计信息脱敏。`tests/acp-provider.spec.ts` 覆盖拒绝、取消、原生拒答与连续故障。`tests/codex-protocol.spec.ts` 覆盖允许和不支持追加输入两种情形。`tests/projector.spec.ts` 验证重新打开会话后记录的结果。
