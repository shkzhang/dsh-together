# Agent Note: Federated Harness selector

Status: implemented

English | [中文](2026-09-11-federated-harness-selector.zh.md)

## Problem

The first federated runtime exposed `/harness` as a command only. That left the composer model seat showing DSH models even when the next turn would run through Codex or Claude Code.

## Decision

The plugin publishes a `federatedHarness` Session projection containing the selected Harness, mode, and provider metadata. The browser half shadows `conversation.input.model` at lower priority and renders one DSH-styled selector: brand-marked Harness buttons across the top, a Default/Plan switch, and the selected Harness's model rows below, each row carrying its own brand mark, display name, the level its slider points at, and an inline slider over the effort levels that model advertises. Harness and mode buttons change only local preview state. A model-row click commits the previewed Harness, mode, and model; releasing or confirming a row's effort slider commits the previewed Harness, mode, model, and effort together, while closing or pressing Escape discards the preview. DSH model rows continue through the shared `modelDirectories` service; external rows submit `/harness <harness> <mode> <model> <effort>` to the Session command Remote. Command and UI changes therefore use one durable command vocabulary and one projection stream.

`@native` clears an explicit external model or effort override. A Host Remote namespace, `federatedHarnessModels`, resolves each external catalog on demand: Codex rows come from `model/list` on its app server and Claude rows from the Agent SDK `supportedModels()` call, so every row carries the reasoning effort levels that model advertises. The catalog caches for five minutes, `modelProbeWarmup` probes once at load, and a failed probe falls back to configured rows. Catalogs stay out of the Session log because they are environment data, not conversation facts.
The client unwraps the transport envelope around every Remote answer (`{ ok, value }`) before reading the Host face's own result. Treating the outer object as the business result leaves the model list permanently empty while every layer reports success, which no unit test covers because each side is locally correct.
A handoff document is written only when the route changed or the target product has no native session yet, and only when the Session already holds conversation to carry: an empty Session's first message is a plain forward. A route change sets a persisted flag that one completing turn clears, so a detour through DSH asks for a fresh handoff on the way back. Every other turn forwards the user's own text and attached images, so the product's own history carries the conversation and the sidecar stays small. Images come from the attachment store and are encoded into each product's native image input.
Switching to another external Harness selects that provider's `defaultModel`, or its first configured model when no default is set, so a model id never carries over between products.

A native DSH conversation can have replies without a federated sidecar. In that case both composer replay and turn routing recover from the Session log: explicit `/harness` choices outrank answer observations, and either outranks the cross-conversation default. Native model selection stays with the host model directory.

## Consequences

The Web selector changes with the selected Harness and preserves native provider execution. Previewing a Harness or mode alone changes no Session selection; a model row or effort gesture is the commit action. Existing DSH model selection remains owned by the standard model directory and `model/selection` event. The plugin does not add a core Session event or copy native Harness settings, Skills, MCP servers, or credentials.

## Verification

The plugin typecheck, 126-case Vitest suite, and browser/Host bundle build pass. An authenticated HTTP Remote call resolved 14 native Codex models and 5 Claude Code models with their effort levels, and the generated `lib/client.js` uses the DSH `window.__ModuleLoader__.load` wrapper while the package manifest declares both `dsh.bundle` and `dsh.client`. The browser probe recorded here predates the preview semantics above: it observed a slider gesture on an unselected row selecting that model and its top level in one action on both the DSH and Codex tabs, which the seat still does. The preview rules themselves — an open seat showing the pending Harness and mode, and closing it committing nothing — are covered by the seat predicates in `tests/decisions.spec.ts` and have not been re-observed in a browser.
