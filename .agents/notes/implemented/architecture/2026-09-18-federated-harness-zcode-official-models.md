# Agent Note: Federated Harness offers only personal-provider ZCode models

Status: implemented

English | [中文](2026-09-18-federated-harness-zcode-official-models.zh.md)
> Superseded 2026-09-19 by the [plan bridge](2026-09-19-federated-harness-zcode-plan-bridge.md): authenticated plans are bridged as personal-provider rows; this note remains the account-push investigation record.

## Problem

Selecting an official plan model (say GLM-5.3-Flash) on a ZCode route failed every turn with `Provider Registry 中不存在 Provider: account:bigmodel-individual-coding-plan`, while personal-provider models (Sub2API) worked. The catalog had been offering both, so the selector advertised rows the adapter cannot serve.

## Investigation

Model creation validates the turn's `modelSelection` against the CLI child's provider registry. Seven probe variants against the real app-server (bundled-seed vs runtime-copy builtin config, `account:` vs `builtin:` provider ids, answering or refusing the runtime-header request, delays, connection keys) all reproduced the failure. Bundle reverse-engineering established:

- The registry's `providers` are instantiated from the config rules **plus the account-provider snapshot**, and the snapshot reaches the CLI only through the `provider/updateAccountConfig` request — the desktop app pushes it into every CLI child it spawns. A standalone app-server child (our case) starts with an empty account source; its own handler even refuses host overrides when a standalone account source exists ("Standalone Account 由本进程管理").
- The pushed entries are stripped to `{builtinModelIds, access: {type, entitled}}`; the access carries **no credential** — the plan api-key stays in the CLI's own encrypted store (`credentials.json`, `enc:v1:` AES-256-GCM, key = sha256 of `ZCODE_CREDENTIAL_SECRET` or a fully local fallback string). A push built from the local plan cache and builtin rules was accepted (`status: "received"`, providerCount 6) yet the registry still instantiated nothing — the remaining gate (resolver merge with template/api wiring, credential placement) is a private internal with no observable contract.
- Neither `account:` nor `builtin:` plan ids resolve in the registry of a host-served child; the session's own available-model list shows personal rows only.

## Decision

Offer only personal-provider rows in the ZCode catalog. Official plan models are dropped rather than selectable-and-broken: serving them requires replicating the desktop app's account push (and the credential plumbing behind it), which is reverse-engineered private behavior that a single app update can silently invalidate. `zcodeModelsFromEndpointRegistry` now reduces the endpoint registry to reasoning-effort metadata only and lists personal providers. The plan-cache and family-selection readers were removed along with the rows they gated.

## Consequences

- Selecting an official model on a ZCode route is no longer possible from the DSH selector; use the desktop app for plan models, or a personal provider (api-key based) through DSH.
- If a future product version exposes a supported account surface for headless hosts, this decision can be revisited; the probe script patterns live in this note and the test fixtures keep the plan-cache shapes on record.
