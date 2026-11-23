---
kind: bug-fix
title: Author the DSH handoff brief on the Session's own route
---

When DSH served the latest turns and the conversation then switched to an external Harness, the brief had no external source to borrow a model from, and the runtime called the `llm` service on the approval reviewer's provider and model. Reviewing an approval and writing a handoff checkpoint are unrelated jobs: the reviewer is tuned to judge a tool call, it may be a small or restricted model, and its account can be unavailable exactly when a checkpoint is needed. The seat and the brief then disagreed about which model the conversation was on.

The brief now runs on the Session's own routed request — the provider and model in `requestHeader().config`, which is what the conversation actually uses — mirroring the external source, which authors its summary on the model that produced the transcript. A Session with no routed request yet falls back to a `handoff.summaryProvider`/`summaryModel` pair in the settings document, and that fallback is the only thing the approval configuration no longer supplies. A missing pair returns undefined, which degrades to the deterministic digest as before.

The approval reviewer keeps its own route. Neither side reads the other's configuration, so changing one cannot change the other's model.

Rejected alternative: keeping the reviewer route as the fallback. It made the summary model an invisible consequence of an approval setting, which is how a checkpoint ends up failing for reasons unrelated to the conversation.
