# Agent Note: Federated Harness bridges ZCode plan models as personal providers

Status: implemented

English | [中文](2026-09-19-federated-harness-zcode-plan-bridge.zh.md)

> Supersedes the "official models are unoffered" decision in [ZCode official-models decision](2026-09-18-federated-harness-zcode-official-models.md): the blocker there was the account-push mechanism, and the bridge below sidesteps it entirely.

## Problem

Official plan models (GLM-5.3-Flash on a BigModel plan) failed in every earlier attempt with `Provider Registry 中不存在 Provider`, because the app-server protocol instantiates account-plan providers only from the account snapshot the desktop app pushes. Selecting a plan model meant opening the ZCode desktop app and switching plans there — while DSH could only offer personal providers.

## Investigation findings

- The desktop app materializes every authenticated plan into `~/.zcode/v2/config.json` as an active provider entry: endpoint and **plain api key** per plan (`options.baseURL` + `options.apiKey`), with plan availability in `coding-plan-cache.json` and the picker's selection in `setting.json` (`modelProviderFamilySelectedKeys`).
- Plans differ by **endpoint + key**, not by request parameters: the coding plans hit `open.bigmodel.cn/api/anthropic` directly with a 49-char signing key (`<id>.<secret>`, identical for individual and team slots); the start (体验) plan hits a `zcode.z.ai/api/v1/zcode-plan` gateway with a 204-char non-signing token; the off-peak plan has its own gateway.
- The runtime signs model requests with the plan credential and rejects anything else: `Client signing credential must contain one separator`. Gateway plans additionally demand challenge headers (raw-token probes return `captcha verify failed`), so they cannot be bridged through a static key.
- Personal providers — the one provider class a standalone app-server instantiates on its own — accept any provider id, their own endpoint, and an api key.

## Decision

Bridge qualifying plans into the personal-provider space. On every spawn and catalog read, the provider reads the product's own files and:

1. synthesizes one personal-provider rule per plan whose entry is enabled, holds a **signing-format key** (exactly one separator — the runtime's own requirement), and is marked available;
2. merges those rules behind the user's own rules (user ids win) into a **DSH-managed config file** under `~/.dsh/federated-harness/zcode-provider-config.json`, written atomically and only on content change;
3. points `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` at the managed file, so the child's registry instantiates the plan rows natively.

ZCode 4.0 can leave the legacy plan entry’s `models` unchanged after the built-in registry adds a model. The selector and app-server use the same registry path and plan resolver. The current bundle version’s endpoint cache takes precedence over its bundled seed unless an explicit registry path is inherited. For an eligible legacy personal or start plan, the resolver takes the exact account provider’s ordered `builtinModelIds` and excludes models it explicitly disables. It uses the legacy model keys only when no usable matching list exists. Registry entries never authorize a plan or supply its credentials; a personal plan cannot inherit a team plan’s model list. The reasoning slider reads the enum from the same built-in registry: endpoint rules that only replace the request mapping do not remove the inherited model-family enum.

The catalog lists `bigmodel-coding-plan/<model>` rows (the entry the ZCode picker points at sorts first) alongside the personal rows; selecting one consumes that plan's quota. Together does not write ZCode-owned configuration.

The model catalog and turn preparation read the running app-server's registry paths. When their contents change, Together updates the managed merge if present and awaits the core's `provider/refreshRegistry` before publishing the new catalog or admitting a turn. A file read alone cannot guarantee that a newly added personal API model is present in the running core. The RPC reloads the registry for existing sessions without restarting the core or replaying a turn. A process that started without a plan bridge keeps reading the personal file until its next launch; the RPC cannot switch configuration paths. Older cores without the RPC retain their native reload behavior.

The child also receives `ZCODE_APP_VERSION` from the installed app's Info.plist when the environment does not carry it — factual provenance (the runtime is extracted from that app), which makes `User-Agent: ZCode/3.12.3` and `X-ZCode-App-Version` match the desktop. The `X-Title` host marker stays `Z Code@cli`: it is the one header that honestly says the host is not the desktop app, and fabricating it would misrepresent the client.

## Scope boundary

Gateway plans (start/体验, off-peak) are not bridged: their endpoints reject static signing keys (challenge verification), and their stored credentials are not signing keys. Those plans remain desktop-app-only; the bridge degrades to personal rows only when they are the sole plans, logging nothing louder than their absence from the catalog.

## Alternatives considered

**Emulating the desktop's account push** (`provider/updateAccountConfig`): accepted by the child but providers never materialized across seven probe variants — private semantics without an observable contract.

**Following the picker with a single dynamic row**: rejected in favor of explicit per-plan rows — stable ids, no surprise switches mid-conversation, and the picker's selection is visible in row ordering anyway.

**Claiming the desktop's identity wholesale** (`X-Title: Z Code@electron`): one header away from the truth and pointless — quota accounting is keyed by account + endpoint, not by host marker.

## Risks

- **File-format dependence.** `config.json`/`setting.json`/`coding-plan-cache.json` are internal product state; an update that reshapes them degrades the bridge to personal rows only (every read is individually guarded), never to a failed turn.
- **Key rotation.** Refreshes and new turns check for changes to the registry inputs, including any bridged plan keys.
- **Non-signing plan credentials** are filtered by the runtime's own separator requirement; if a future plan ships a different valid shape, the filter needs revisiting — the failure mode is absence from the catalog, not a broken turn.
