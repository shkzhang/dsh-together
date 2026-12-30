# Share automatic quota checks across pickers

Implemented · English | [中文](2026-12-30-oauth-quota-refresh.zh.md)

The footer and model card read snapshots. A CC Switch change can precede mounting a picker, so a new subscriber receives the pending refresh state and an older catalog response cannot settle the new request. Favorites use the focused or hovered engine independently of the selected session.

The Host owns the timer, per-engine counts, cooldown and in-flight work. External turns complete through the pre-step handler, so count successful human main-chat turns after projection rather than counting DSH completion events. `refreshOnQuotaHover` remains the saved opt-in. The [manual](../../../../docs/README.md#switching-and-picker) lists the triggers and account requirements.

A cached quota does not establish current authentication. Codex and Claude Code inspect the native account before reading usage. Supported ACP adapters compare the unique direct OAuth profile from CC Switch before and after the probe. Missing evidence skips the check; a stale response cannot overwrite a newer manual reading or a cleared account.

`tests/auto-quota.spec.ts` covers timing, coalescing, disposal and stale results. Provider tests cover account checks. `tests/quota-hover-and-approval-ui.spec.ts` and `tests/harness-settings-ui.spec.ts` cover the picker and settings.
