# Agent Note: Startup discovery and package identity

Status: implemented

English | [中文](2026-11-29-startup-discovery-and-package-id.zh.md)

The Host resolves local runtimes without starting them. Discovery is transient: storing it as user preference would keep an uninstalled Harness enabled and suppress detection on another machine. Explicit user switches apply to selection, not provider registration or existing sessions. The Profile controls registration.

On Windows, ZCode discovery checks standard per-user and system install paths, then existing uninstall registry entries for custom install locations. A match requires both the desktop executable and its packaged agent core.

Manual redetection updates the in-memory availability without writing preferences. A ZCode core missing at startup can be registered on redetection only under an enabled Profile.

Saved runtime paths are loaded at Host startup below explicit Profile paths and above automatic discovery. Settings accept local same-origin writes only: changing this value can select the next executable the Host launches. Restart applies the new path without changing any existing process.

An empty approval route requests automatic selection from DSH's registered text model catalog. DeepSeek-V4.1-Flash is preferred on the DeepSeek provider when listed. Stored nonempty values are not migrated: previous releases could save the same values for an inherited default and for a deliberate choice.

The package, Bundle row and client module load as `dsh-together`. The shared state path and recorded Session identifiers are unchanged. A Profile upgrading from the old package must not load both instances.
