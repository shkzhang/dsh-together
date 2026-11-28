# Agent Note: Live Harness and model choices

Status: implemented

English | [中文](2026-11-26-live-harness-choices.zh.md)

## Decision

The Host profile owns provider registration; the user settings document determines which Harnesses and model IDs are available for new choices. Saving preferences must not dispose a provider, replace a Session binding, or cancel work. The picker reads persisted preferences when it opens and updates from the confirmed settings response when a toggle is saved. The settings page consumes the unfiltered catalog so that hidden entries can be enabled again. Existing Session state remains separate from the menu and fresh-session seed.

ACP model catalogs are observed during normal session creation or restoration. The settings page does not create a third-party conversation merely to populate a picker; an adapter with no observed catalog can use configured model IDs or the CLI default.
