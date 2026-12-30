# Report the current turn separately from available models

Implemented · English | [中文](2026-12-30-harness-model-discovery.zh.md)

The picker may already show a choice for the next turn. The DSH model used to admit external tools is not the external model. Together captures the execution selection for the session at the start of the turn and releases it at `turn/end`. The regular turn prompt and `list_harness_models` use that snapshot. An unset model or effort stays `null` rather than borrowing a catalog default. Configured members use their own role selection.

The prompt carries only the selection. Discovery is read-only and independent of [session creation](2026-12-29-create-session.md). Always sharing the tool does not override the agent's tool restrictions. A scoped replacement does not inherit Together's review exemption. External engines use their cached catalogs without starting a CLI. DSH supplies provider-specific text models and resolves details only for matches on the requested search or exact-ID page.

`tests/harness-models.spec.ts` checks filtering, provider ambiguity, pagination and cache failures. `tests/settings-runtime.spec.ts` checks the prompt against the turn selection and tool visibility. `tests/federated-mcp-server.spec.ts` checks discovery with deferred tools. `tests/loader-composition.spec.ts` verifies registration without a session controller and denial of an unapproved scoped replacement.
