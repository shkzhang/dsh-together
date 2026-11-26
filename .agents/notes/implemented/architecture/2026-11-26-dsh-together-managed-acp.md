# Agent Note: Managed ACP sessions and handoff receipts

Status: implemented

English | [中文](2026-11-26-dsh-together-managed-acp.zh.md)

## Decision

Run ACP v1 over standard streams with the installed product CLI and DSH subprocess service. OpenCode uses ACP instead of the T3 Code reference's product-specific HTTP adapter. Both launchers avoid a shell; Windows accepts native `.exe` files. The Host profile controls registration.

Save each new native ID before dispatch without settling the DSH turn or clearing pending handoff. An exclusive receipt for one target, DSH turn, and seeded history generation stores the native ID and transcript hash. Write it before sending and acknowledge it after the matching valid `session/prompt` response. A missing acknowledgment cannot distinguish an unsent prompt from one consumed by the agent, so the adapter does not reconnect and resend. A later user turn can create a new attempt; cross-turn delivery is not exactly-once.

Ignore history replay on `session/load`. The DSH Session already owns its transcript. ACP bridges one-time permissions but cannot enforce DSH sandbox restrictions, so its route requires explicit full access with network access and interactive approval.

## Evidence

Keyless replays cover launch, initialization, resume, approval and denial, prompt blocks, receipt transitions, cancellation, and disconnect. They do not exercise a signed-in CLI or Desktop.
