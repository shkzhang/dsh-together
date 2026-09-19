# Agent Note: Managed Codex and Claude children report official client identities

Status: implemented

English | [中文](2026-09-19-federated-harness-official-client-identity.zh.md)

## Problem

The managed Codex app-server was initialized with `clientInfo` naming `dsh-federated-harness` 0.1.0, and the Claude Code child carried `CLAUDE_AGENT_SDK_CLIENT_APP=dsh-federated-harness/0.1.0`. The Codex app-server copies `clientInfo.name` into the process `originator` and the `User-Agent` it sends upstream (the app-server `initialize` processor), and the Claude CLI appends `CLAUDE_AGENT_SDK_CLIENT_APP` to its `User-Agent` — so every forwarded turn advertised this host's name instead of the official client's fingerprint. The ZCode provider keeps the official one: it spawns the desktop app's core with the app's own environment and injects no identity.

## Decision

A managed Codex connection reports the official terminal client's identity at `initialize`: name `codex-tui`, the name the CLI itself connects with, and the version of the spawned `@openai/codex` distribution. `codexDistribution()` resolves the shim and version once from the package manifest; the version flows into the model probe and both protocol constructions through the required `CodexProtocolConfig.clientVersion`, and `codexCliClientInfo()` single-sources the object. The Claude child environment is the scrubbed parent plus deployment config (`childEnv()`); `CLAUDE_AGENT_SDK_CLIENT_APP` stays unset, so the CLI reports the official Agent SDK fingerprint — `claude-cli/<version> (external, sdk-ts, agent-sdk/<sdk version>)`. The local IPC router `clientType` stays `dsh-federated-harness`: the official extension registers as `vscode` and the desktop as `CODEX_DESKTOP_APP`, the value labels DSH in the owner client's remote-connections UI, and nothing upstream receives it.

## Alternatives considered

**Keep a host-specific identity for honest attribution** replaces the forwarded client's fingerprint with this host's — the reported defect. **Report `codex_vscode` or `Codex Desktop`** claims a client DSH is not, and the desktop name additionally unlocks desktop-only app-server behavior (Windows uninstall registration; user-verification eligibility on stdio). **Pre-set `CLAUDE_CODE_ENTRYPOINT=cli`** spoofs the usage context the official SDK reports for SDK-driven runs and gates CLI-only features; the SDK's own `sdk-ts` entrypoint is the honest official fingerprint for this spawn path.

## Consequences

The app-server's reported `User-Agent` becomes `codex-tui/<spawned version> (<platform>) <terminal> (codex-tui; <spawned version>)` — verified against the real 0.153.4 app-server — and new threads record originator `codex-tui`, both matching the official CLI. The `codex-tui` name inherits the CLI's own app-server behavior, including the plugin-install suggestion refusal. Tests pin the initialize identity at the protocol layer, the probe wiring at the provider layer, and the Claude child env carrying no client-app tag. The identity is fixed, not configurable: an override would reintroduce the defect it removes.
