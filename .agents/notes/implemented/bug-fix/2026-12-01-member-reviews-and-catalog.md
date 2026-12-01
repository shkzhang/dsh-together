# Agent Note: Member approval cards and model catalog updates

Status: implemented

English | [中文](2026-12-01-member-reviews-and-catalog.zh.md)

## Decision

An external permission request carries adapter-supplied arguments to the reviewer through metadata on the existing approval request. The reviewer retains its Session-log lookup when those arguments are unavailable. For configured members, the approval and replay card share an ID keyed by DSH turn, step, and native tool call. The UI matches it in the member's Session review feed instead of looking in the lead's transcript. Publishing a second executable tool event would give the DSH loop work already owned by the native Harness, so the member timeline stays display-only.

The team picker follows DSH's model-registry events. In the same client, Harness settings, the team picker, and the conversation picker share successful native catalog reads. Opening an external role probes its catalog because the external runtime need not announce changes. Failed reads retain earlier options. An unavailable saved model remains visible without silently changing the role.

## Verification

Keyless tests exercise the member approval request through the host service and reviewer, ACP arguments from a preceding tool update, live and settled review matching across two steps, and catalog events without overwriting a saved route. Earlier audit records without call IDs are not retroactively attributed.
