# Agent Note: Startup discovery and package identity

Status: implemented

English | [中文](2026-11-29-startup-discovery-and-package-id.zh.md)

The Host resolves local runtimes without starting them. Discovery is transient: storing it as user preference would keep an uninstalled Harness enabled and suppress detection on another machine. Explicit user switches apply to selection, not provider registration or existing sessions. The Profile controls registration.

On Windows, ZCode discovery checks standard per-user and system install paths, then existing uninstall registry entries for custom install locations. A match requires both the desktop executable and its packaged agent core.

On macOS, standard locations take priority. For other locations, Spotlight provides candidates without a recursive scan; the ZCode publisher signature is required because discovery can cause the Host to execute the core. The bundle identifier alone does not establish the publisher. An explicit local path works for unindexed or modified bundles.

Manual redetection updates the in-memory availability without writing preferences. A ZCode core missing at startup can be registered on redetection only under an enabled Profile.

Saved runtime paths are loaded at Host startup below explicit Profile paths and above automatic discovery. Changing the path can select the next executable the Host launches, so settings accept only local same-origin writes or authenticated loopback requests marked by the Desktop renderer. The Desktop proxy strips browser origin headers on its local hop. Restart applies the new path without changing any existing process.

An empty approval route requests automatic selection from DSH's registered text model catalog. DeepSeek-V4.1-Flash is preferred on the DeepSeek provider when listed. Stored nonempty values are not migrated: previous releases could save the same values for an inherited default and for a deliberate choice.

The reviewer invalidates its cached catalog when DSH changes provider registrations, and the open settings page reloads only the catalog fields. Keeping the approval form separate prevents provider discovery or reconnection from discarding unsaved rules.

The package, Bundle row and client module load as `dsh-together`. The shared state path and recorded Session identifiers are unchanged. A Profile upgrading from the old package must not load both instances.
