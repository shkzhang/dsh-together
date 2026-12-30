# Return service failures to the requesting tool

Implemented · English | [中文](2026-12-30-return-review-errors.zh.md)

An ACP prompt can end immediately after `reject_once`. A notice in the next DSH step then reaches the agent only after a new input. When the review service fails under the deny policy, the approval request carries a local callback for the adapter. The call remains denied. Only the safe diagnostic goes to the agent; endpoint details stay in the audit. A reviewer decision or human denial is not a service failure.

Claude Code and ZCode accept denial text. Codex can steer the active turn, but its approval response must not wait for that RPC. ACP accepts an option ID only. Together records the tool error and, on `end_turn`, sends at most one diagnostic prompt in the same session and DSH turn. The prompt excludes the command. Repeated failures cannot start a loop. Cancellation and refusal do not restart a prompt.

The adapter settles a visible call immediately because the CLI may omit the completion event after a denial. A later result for that call cannot overwrite the diagnostic. The projector accepts a recorded, nonempty review error when the CLI supplies no assistant text. Ordinary empty replies and unfinished calls still fail validation.

`tests/loader-composition.spec.ts` checks request isolation and audit redaction. `tests/acp-provider.spec.ts` checks denial, cancellation, refusal and repeated failure. `tests/codex-protocol.spec.ts` checks both accepted and unsupported steering. `tests/projector.spec.ts` checks the recorded result after reopening the session.
