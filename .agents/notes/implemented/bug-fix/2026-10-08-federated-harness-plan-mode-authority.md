# Agent Note: The logged plan state is the one collaboration-mode authority

Status: implemented

English | [中文](2026-10-08-federated-harness-plan-mode-authority.zh.md)

## Cause

A session's collaboration mode had two unconnected writers. The Harness seat wrote the sidecar and the remembered selection, while the native `/plan` command and plan review wrote only `plan/mode` events, so exiting through the built-in chip left the seat and routing in plan. The selector re-sent the session's current mode on every model pick because opening the card seeded the preview with the committed route; together with the remembered-selection rule, an inherited plan mode re-cemented itself as the new-conversation default. ZCode passed the permission mode only on `session/create`, so a resumed session kept the mode it was created with and a seat that left plan still ran plan on the product side. The projection and fork inheritance folded a command without a mode to `default`, which disagreed with the runtime's own keep-the-current-mode rule.

## Decision

The session log is the authority and the sidecar is its routing cache. A plan selection on any Harness drives the DSH plan service, so the built-in plan UI shows the mode for external products too; a live `plan/mode` append reconciles the sidecar through `session/event`, and a pre-step scan of the newest logged state heals sessions that last ran on an older host. Both directions treat the flip as an explicit user choice that updates the remembered default. The selector seeds no preview when the card opens: the mode rides a commit only when the user clicked Default or Plan in that interaction, and `/harness` grammar treats the mode as optional because `default` and `plan` are a closed vocabulary, so a model may follow the harness directly. ZCode restates the mode through `session/setMode` on every resumed turn, the way the Codex turn restates its sandbox and approval policies. The projection and fork inheritance keep the selection's mode when a command names none and fold `plan/mode` events; the projection `stateVersion` rose to 3 so cached folds re-materialize.

## Validation

Unit tests cover the shifted grammar in both parsers, mode preservation and `plan/mode` folding in the projection and fork inheritance, the external plan selection driving the controller, the live and pre-step reconciliation into sidecar and settings, and the resumed ZCode turn restating default and plan through `session/setMode`. The full suite, typecheck, and build pass; the bilingual README and this note record the semantics.
