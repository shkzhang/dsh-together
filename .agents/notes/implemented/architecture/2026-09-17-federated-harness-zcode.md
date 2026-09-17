# Agent Note: Federated Harness routes ZCode turns

Status: implemented

English | [中文](2026-09-17-federated-harness-zcode.zh.md)

## Problem

The Bundle routed turns through Codex and Claude Code only. ZCode — the Z.ai GLM harness — exposes no ACP surface and no standalone CLI distribution: the agent core (`zcode.cjs`, CLI 0.16.5 inside desktop app 3.12.3) ships inside the installed app, and the public docs describe only the desktop product. A third adapter had to pick a contract that the installed product actually keeps, without a public protocol to rely on.

## Proposal

> Updated 2026-09-18: the adapter now drives the product's `app-server --stdio` protocol instead of the headless one-shot mode; the paragraphs below record both contracts.

The adapter now speaks the ZCode Protocol directly: one long-lived `app-server --stdio` process (the same one the desktop app drives) serves every session. The wire is line-framed JSON without a JSON-RPC envelope — `{id, method, params}` requests, `{id, result}` responses, bare `{method, params}` notifications, and server-to-client requests whose string ids must be echoed. A turn is `session/create` (or `session/resume`) → `session/subscribe {deliveryKind: "desktop-continuous"}` → `session/send`; assistant text streams through `session/event` `model.streaming` deltas, permission questions arrive as `interaction/requestPermission` server requests and are answered `{decision: "allow"|"deny", reason?}` (the option-object shape the desktop UI uses internally is rejected by the strict schema), structured questions ride `interaction/requestUserInput`, and `turn.completed` settles the turn. The chosen model rides `session/send` as `modelSelection {providerId, modelId, options.reasoningLevel}`, so the selector's rows — personal providers included — apply per turn. The durable projection still reads the session timeline from the CLI's database past the binding cursor, with the settled response as the fallback. `session/send` refuses a second prompt for a running turn (-32010), so steering stays off.

The original headless contract, kept for the record: one `--prompt --json` process per turn carrying the prompt, permission mode, resume identity, and attached images on its argv. It still works, but it streams nothing and answers no permission question — the two limitations that forced the protocol move.

The first version drove the CLI's own headless mode, one process per routed turn. The turn's prompt, permission mode (`build`/`edit`/`plan`/`yolo`), resume identity, and attached images ride the argv; the process prints a settled result as JSON when the turn ends (`sessionId`, `turnId`, `response`, aggregate `usage`). Because nothing streams while the turn runs, the provider reads the session's persisted timeline from the CLI's own SQLite database (`~/.zcode/cli/db/db.sqlite`, WAL, read-only) past the row id the previous turn projected, and maps assistant `text`, `reasoning`, and `tool` parts into the same `HarnessEvent` stream the Codex and Claude adapters emit; an unreadable database falls back to the settled response text alone. The binding stores the native `sess_…` id and the timeline cursor, so later turns resume with `--resume` and catch up from the cursor.

## Decision detail

- **Registration follows the installed product.** `zcode.enabled` gates the config row, but registration probes for the agent core (config `binary`, then `GLM_BINARY_PATH`, then the standard app-bundle locations). A miss logs one warning and leaves ZCode unselectable instead of failing every Session the router serves; an explicitly configured `binary` that does not exist still fails at load, because that is self-contained misconfiguration.
- **Permissions fail closed.** The headless CLI has no permission client: in `build` mode every mutating tool is auto-denied inside ZCode ("No permission client configured") instead of blocking or asking. The mapping therefore never widens the DSH knob — `plan` maps to `plan`, full access to `yolo`, and `workspace-write` reaches `edit` only when the Session already answers approvals itself (`never` policy or the auto-approve preset); every ask-approving Session runs `build` and gets the model's own refusal text. Approvals cannot round-trip to DSH mid-turn; that is a recorded limitation, not a silent one.
- **Model selection stays account-level.** `--model` is not a headless flag and a `--settings` override produced no effect, so the provider runs the signed-in account's default model. A model chosen for a ZCode route is recorded with the selection and warned about in the Host log; the capability table reports `per-session-model` unavailable.
- **The model catalog comes from the product's own caches.** `zcode-builtin.json` (the endpoint registry the desktop app refreshes) names each builtin plan provider's models (`providerRules[].config.builtinModelIds`), the plan authentication cache (`coding-plan-cache.json`) says which plans the account can use, the provider-family selection (`setting.json`, `modelProviderFamilySelectedKeys`) says which plan the picker chose, and `provider_config.json` carries the personal providers' model orders. `listModels()` reads only those fields — the personal configuration file holds credentials, so its reader keeps a field whitelist and never touches `access` entries — and produces plan rows first, then personal rows with qualified ids (`sub2api/glm-5.3`) so a model offered by both a plan and a personal provider stays two distinguishable rows. Reasoning levels come from the registry's `providerSiteRules` (`optionSpecs.reasoningLevel.values`, matched by lowercase regex), so each row carries the effort levels the product itself would offer. A plan the account can use but did not select stays off the list: an available start plan's GLM-5.2/GLM-5-Turbo otherwise leak into an individual-plan account.
- **Steering is absent by construction.** A headless process takes no mid-turn input, so the provider never registers a steering sink and the runtime's inbox fallback runs the message as its own turn.
- **Per-step usage timing.** A step that ran tools flushes its text before its `step-finish` tokens exist, so its assistant group carries no usage; the turn's aggregate usage from the final JSON is attached to the last assistant event only when no step reported its own.

## Alternatives considered

**The CLI's `app-server` JSON-RPC protocol.** The desktop app itself spawns the core with `app-server --stdio`, so the protocol carries the whole product — streaming items, `permissionRequested`, modes. It is undocumented, unversioned for external consumers, and every integration would pin an internal wire shape that the app can change silently. The headless flags (`--prompt --json --resume --mode --attach`) are the contract the CLI actually offers scripts (it even keeps a legacy headless-launcher flag), so the adapter takes the supported-looking surface and reads facts from the settled result and the product's own database instead of speaking an internal protocol.

**Projecting only the final JSON.** One assistant message per turn would work forever but shows no tool activity, which is most of what a coding turn does. The timeline read is best-effort by design: every failure path degrades to the final-JSON projection rather than failing the turn.

**Waiting for ACP.** The bundle carries no ACP strings and ZCode's docs describe no programmatic surface; adapting through a hypothetical future protocol would leave the harness unreachable today.

## Risks

- **Compatibility follows the installed app.** An app update that changes the headless flags, the result JSON, or the session database breaks the adapter; `zcode.binary` pins one copy against drift, and the README names re-verification as the upgrade cost.
- **The timeline schema is inferred, not specified.** Unknown part kinds are skipped rather than rejected, and the cursor is a row id, so a schema change costs enrichment, never the turn.
- **Shared credentials and database.** The provider reads the same database the desktop app writes over WAL and relies on the user's shared ZCode sign-in; both are stated in the README as product-owned surfaces the adapter never writes.
