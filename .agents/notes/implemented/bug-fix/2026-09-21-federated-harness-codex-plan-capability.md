# Agent Note: Codex plan turns advertise the experimental app-server capability

Status: implemented

English | [中文](2026-09-21-federated-harness-codex-plan-capability.zh.md)

## Problem

The Codex adapter sends `collaborationMode` for plan turns, but both the managed app-server protocol and the model probe initialized Codex with `experimentalApi: false`. The app-server rejects the turn before model execution with `turn/start.collaborationMode requires experimentalApi capability`.

## Decision

The adapter owns one `CODEX_CLIENT_CAPABILITIES` value with `experimentalApi: true` and `requestAttestation: false`. The managed turn protocol and the model-list probe use that same value, so a plan turn and its model discovery negotiate the same client capability set. Plan mode keeps the native `collaborationMode` request instead of silently dropping it.

## Alternatives considered

**Remove `collaborationMode` from plan turns.** This avoids the protocol rejection but changes a selected native plan turn into an ordinary turn, so the DSH mode would no longer mean what the user selected.

**Advertise the capability only for plan turns.** This would make initialization depend on the later turn mode and would leave the model probe on a different handshake path. One shared value keeps both app-server entry points aligned.

## Consequences

Codex plan turns reach the app-server capability check and can execute their native collaboration mode. Hosts that ignore the experimental capability keep the existing non-plan behavior; the adapter does not add a fallback that hides a protocol mismatch.

## Verification

`tests/codex-protocol.spec.ts` asserts the initialization capabilities and the existing plan-turn request. The plugin typecheck and the focused Codex, remote-bridge, and ZCode tests pass after the change.

