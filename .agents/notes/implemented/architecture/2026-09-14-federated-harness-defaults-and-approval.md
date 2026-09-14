# Agent Note: Federated Harness defaults and approval settings

Status: implemented

English | [中文](2026-09-14-federated-harness-defaults-and-approval.zh.md)

## Problem

New Sessions need one configuration object for their initial Harness and mode. Approval settings also need a visible distinction between a draft and the persisted reviewer behavior, including the network permission.

## Decision

`Config.newConversation` is the primary object for the initial Harness and mode. `defaultHarness` and `defaultMode` remain accepted aliases for existing Profile rows, and a value in `newConversation` takes precedence when both forms provide it. `FederatedStateStore` stores the grouped defaults and retains a legacy constructor form for direct consumers that still pass two values.

The auto-approval panel keeps a draft beside the last saved document. Field edits and restoring all defaults update only the draft; the explicit Save action validates and persists the complete settings document before replacing the saved snapshot. The Host reviewer reads the same cached document, so the saved network setting and reviewer settings take effect together.

## Alternatives considered

**Separate primary defaults** would keep Harness and mode easy to override independently, but would leave new-conversation configuration split across unrelated keys. The grouped object keeps the initial route and mode as one Session default while preserving aliases for existing rows.

**Saving every control immediately** would make a checkbox or text edit change reviewer behavior before the user finishes the form. The draft and explicit Save action keep that side effect visible and atomic; restoring defaults remains reversible until the user saves.

## Consequences

Profiles can describe new-conversation defaults under one key without requiring a migration, and deployments that still use the aliases continue to load. When both forms are present, the grouped object is authoritative.

Approval settings are not applied by browser-side edits alone. A successful Save is the observable commit point, while reloads show the persisted document and the panel marks unsaved edits before that point.

## Verification

The plugin typecheck and Vitest suite pass with 20 test files and 115 tests.
