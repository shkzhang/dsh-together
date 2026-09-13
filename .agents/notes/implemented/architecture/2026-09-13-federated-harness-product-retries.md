# Agent Note: A product's own retries show on DSH's retry row

Status: implemented

English | [中文](2026-09-13-federated-harness-product-retries.zh.md)

## Problem

Every route retries a transient upstream failure inside the turn, and only the DSH route said so: the shipped client draws a retry row from DSH's `llm/retry` chain, while a Claude Code or Codex turn stayed silent for the whole retry window and then produced one terminal error. The products do report the attempts — the Claude CLI emits a `system`/`api_retry` message per scheduled retry (`attempt`, `max_retries`, `retry_delay_ms`, `error_status`), and Codex emits an `error` notification with `willRetry: true` — but the plugin dropped both.

## Decision

**Carry the product's retries onto DSH's own chain.** A new `model-retry` harness event has two phases (the scheduled wait, and the attempt that followed it); the projector records them as the session's `llm/retry` and `llm/retry-started` events under one per-turn retry id, so the shipped `model-retry` row renders the attempts, the published budget, the wait, and each attempt's reason — in real time, with no new client surface. The Claude mapper numbers the reason with the product's own attempt counter; Codex numbers nothing, so its rows carry the message alone.

**The chain is a record, not a policy.** Rows are appended in `mode: 'always'` unless the product published an attempt budget, so DSH never claims a bound it does not enforce; the terminal failure stays the failure row it already was.

## Consequences

Retries read identically on all three routes, and a turn that is still waiting on a gateway shows why while it waits. The row reports what the product said: an attempt count that may differ from the gateway's own retry accounting, and a wait the product published rather than one DSH measured.

## Verification

Plugin typecheck, build, and 105 cases pass (new: the scheduled retry and its started phase, the connection-failure reason, the name-before-id mark rule). Live on the Claude route against a gateway that refuses `deepseek-v4.1-flash`: the retry row `正在重试模型请求（1/1）` appeared three seconds into the turn, and the terminal failure followed at 178 seconds — the same attempt count the CLI reported, rendered before the turn could fail.
