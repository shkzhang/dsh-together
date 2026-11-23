---
kind: bug-fix
title: Keep Claude background subagent projections open until the native outcome
---

A Claude `Agent` tool's `async_launched` result closes the parent tool call, not the child run. The retained SDK connection owns the read-only child projection. It joins the call's native tool id to task and run ids from SDK lifecycle events, and uses the launch receipt's agent id to read that agent's saved transcript through the SDK. Transcript records must also name the originating tool call. This preserves tool activity that the SDK message stream can omit without waking the parent turn or adding model input.

A terminal notification closes the child after a final bounded transcript read. A connection ending without a terminal notification records the child as stopped. The sidebar queries the external owner for live state because the projection never prompts or runs a DSH agent. Jobs remain the native task control surface. Previously written sessions are not migrated.
