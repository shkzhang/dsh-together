# Agent Note: Native plan quota

Status: implemented

English | [中文](2026-11-28-native-plan-quota.zh.md)

The Remote method only reads the latest quota attempt. The catalog probe owns the quota deadline and any separate official CLI process; models remain selectable if quota is late or unavailable. Persisting quotas alongside catalogs could display a previous login’s allowance after startup, so the projection stays in memory and includes the observation time.

Use an official local client operation without sending a model prompt. A separate CLI invocation is appropriate when a quota operation does not share the model discovery transport. OpenCode's usage route is bound to a fresh loopback-only `serve --stdio` instance with an ephemeral server password; that probe does not access an external billing URL or read existing credentials. Session token counts and spend budgets do not substitute for subscription limits. Cursor’s interactive read is allowed only in a newly created empty workspace, in ask mode, after the CLI renders the selected built-in `/usage` completion. An unrecognized screen is unavailable, not a reason to call a billing URL. ZCode’s app-server usage query only reports local usage; its Desktop account-entitlement operation is not exposed on that protocol.

ZCode stores materialized official Coding Plan keys in the active provider configuration, separately from its personal provider overlay and login token store. The lookup accepts only enabled personal Coding Plan IDs on their matching official hosts. It falls back to a matching API Key in the personal provider overlay only when no active plan is eligible, not after a failed request. Provider selection in DSH and third-party model selection in ZCode do not make third-party keys eligible. Fixed HTTPS destinations and rejected redirects keep the key at its vendor. A dedicated Host environment variable can override discovery, and profiles can disable the lookup. The model catalog owns refreshes; turns do not trigger quota requests.
