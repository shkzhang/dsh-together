---
kind: bug-fix
title: Display Claude task telemetry in DSH Jobs
---

Claude SDK system frames describe task or session state, not messages consumed by the native model. The conversation mapper does not project those frames. The connection forwards task lifecycle frames to the Jobs mirror, keyed by task id and run id, and retains its own busy/idle tracking. A real native input still opens a continuation and appears in the transcript. Permission delivery is independent of the job mirror.

The job progress writer updates one live roster row. A terminal notification supplies the outcome and its summary; a terminal patch supplies a fallback when the connection closes without that notification. The SDK and DSH may still deliver their ordinary completion notifications.

Older sessions retain their original rows. The JSON handoff, transcript export, and fallback digest exclude only rows whose stored Claude notice source and native frame identity identify task or session telemetry. Human messages and model-visible native notifications are retained even if they refer to the same task.
