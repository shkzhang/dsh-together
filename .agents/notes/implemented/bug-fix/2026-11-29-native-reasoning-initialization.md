# Agent Note: Initialize native reasoning before the first DSH request

Status: implemented

English | [中文](2026-11-29-native-reasoning-initialization.zh.md)

## Problem

On the Windows preview, a new DSH conversation and a conversation just switched from Claude Code to DSH reported `INVALID_REQUEST` for `thinking`. Selecting a reasoning effort manually restored sending. The screenshot does not identify the rejected wire value. The DSH model picker commits through the Host model selector, but creating a conversation or selecting `/harness dsh` does not invoke that picker.

## Decision

Resolve the current native model’s reasoning metadata in the awaited `agent/created` hook for DSH and before committing a switch to DSH. Preserve supported explicit choices. Replace a missing or unsupported effort with the advertised default, or leave the effort unset when no default exists. Commit through `Agent.model.select` so the session records the value. A failed metadata lookup leaves the existing selection unchanged; a concurrent newer model selection wins.

## Alternatives considered

**Rewrite the request.** Official Desktop snapshots the route and effort before `agent/pre-step` and rejects attempts to change them in `agent/request`. Initializing the session selection before preparation avoids that conflict and takes no dependency on the picker mounting first.

## Consequences

This does not write profile defaults or pass an external Harness effort to DSH. The keyless regression checks cover model selection and its timing; the original Windows provider rejection still needs a live recheck.
