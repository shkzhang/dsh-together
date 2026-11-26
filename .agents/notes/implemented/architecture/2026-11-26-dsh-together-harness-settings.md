# Agent Note: Separate saved Harness settings from loaded adapters

Status: implemented

English | [中文](2026-11-26-dsh-together-harness-settings.zh.md)

## Decision

Show saved enablement, policy applied at plugin load, and adapter registration separately. An auto-saved switch does not restart a provider or disturb an active turn. The Host profile remains authoritative when it disables a Harness.

Runtime inspection uses the existing Typert service. The client requests only a known Harness and whether to probe. The Host selects its own command and configuration, and only registered adapters are eligible. Codex resolves its configured executable and runs a bounded `--version` command on request; Claude Code and ZCode expose locally available SDK or application metadata. These diagnostics do not validate authentication or execute a turn. Concurrent version requests share one in-flight probe per adapter.

The default-model control uses the conversation selector's model catalog and preserves a stored selection when discovery fails. It uses the existing settings fields and does not migrate sessions or native thread bindings.
