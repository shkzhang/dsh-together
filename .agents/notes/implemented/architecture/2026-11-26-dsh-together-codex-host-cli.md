# Agent Note: Codex uses the Host CLI by default

Status: implemented

English | [中文](2026-11-26-dsh-together-codex-host-cli.zh.md)

## Decision

Use the DSH Host's existing Codex installation, as T3 Code does in Existing mode. Host CLI updates no longer require a plugin release. An explicit absolute executable takes precedence over discovery in the Host PATH; relative PATH entries are ignored so changing the workspace cannot select a different executable. Windows native launch accepts `codex.exe`; command wrappers require a separate launch design.

Model discovery and turns use the same launch resolver. Reconnect reuses the executable prefix and environment overrides selected at turn start. The pinned npm shim is an opt-in compatibility mode. Only that mode adds Electron's Node-mode flag.

The app-server handshake identifies `dsh-together` with the integration version. A separate `--version` probe reports the selected CLI version and waits for the managed process range to exit. It does not initialize the app-server. The [Harness settings page](2026-11-26-dsh-together-harness-settings.md) exposes the probe.

## Compatibility

A Host without Codex on PATH must configure an absolute executable path or opt into bundled mode. The plugin's package identifier, DSH session routing keys, and native thread bindings do not change.
