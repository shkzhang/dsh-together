# Check Plan support before selecting a worker

Implemented · English | [中文](2026-12-30-worker-plan-admission.zh.md)

A selected mode records intent, not enforcement. ACP can report a task list without restricting what an agent may do. Accepting an ACP Plan selection left a session bound to a mode that failed at the first prompt. Retrying in ordinary mode could permit changes during a read-only task.

Together advertises `worker-plan` and checks the registered adapter’s `plan` capability before changing the selection. Only native or bridged support qualifies. Native DSH workers also require the agent’s plan-mode service. The ACP guard distinguishes a Plan request from editing a prior turn even for callers that bypass selection.

`tests/loader-composition.spec.ts` checks the public service against all built-in adapters. `tests/runtime.spec.ts` checks selection and controller state; `tests/acp-provider.spec.ts` checks that rejected requests do not launch ACP.
