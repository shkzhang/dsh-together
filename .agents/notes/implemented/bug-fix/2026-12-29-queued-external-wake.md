# Resume pending team messages after an external turn

Implemented · English | [中文](2026-12-29-queued-external-wake.zh.md)

## Symptom and cause

A member reports progress or finishes while the parent runs an external turn. The report reaches the inbox, yet the parent may wait for another user message. Together handles the turn inside `agent/pre-step` and returns `reject`, which ends the driver before its usual pending-input check. The previous wake list omitted team messages. Checking before idle also missed notices arriving during teardown.

## Decision and effect

Delivery already succeeded. The missing operation is waking the driver. Both ordinary and synthetic turns schedule the same check after `whenIdle()` without blocking the pre-step. Skip canceled turns and drained queues. Pending next-turn input or an eligible next-step notice can wake the driver. Include `agent-message`, `subagent-settled` and legacy `team-message`. Reports and settlements remain distinct. Approval and unknown context alone stay silent.

Use `agent.wake()` where available. The host claims queued messages in order without a canceled removal or a new insertion. On older hosts, followup appends to the queue. Move only the last queued turn, or the last eligible notice if no turn is queued. A failed removal stops the retry. Together ignores the synchronous discard for that move so a live background connection stays open. No polling, additional queue or change to mid-turn steering is needed.

An external hidden request sends only its own prompt. When the host claims asynchronous notices in the same batch, Together returns the original notices to the front of the next-step queue in order. Only IDs admitted by the pre-step policy and absent from both queues qualify. The inbox splice records the return before the hidden request runs, so a provider error cannot consume the reports and a later cancellation can still clear them.

## Verification

Run `tests/steering.spec.ts`. Cover each source alone, mixed queues, late arrivals, consumption or cancellation before idle, passive notices, legacy queue order and background cleanup. For hidden requests the simulated provider checks isolation, failure and exactly-once delivery in the next regular turn against the session log.
