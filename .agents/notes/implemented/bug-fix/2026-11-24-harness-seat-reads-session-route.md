---
kind: bug-fix
title: Initialize the Harness seat from the Session's own route
---

The client projection initialized every Session from the remembered last selection, while the turn routed on that Session's own `state.v1.json`. After the user picked a Harness in one conversation, a reload re-materialized unrelated Sessions with that new seed: the seat showed the picked Harness and model while the sidecar still named the previous route. The request then ran on the product the seat did not show. The composer also suppressed the correcting click — `chooseHarness` returns early when the clicked Harness already reads as active — so the drift persisted and the turn failed on the hidden route's own upstream error.

`init` now prefers the selection persisted in the Session's sidecar, which is the same value the next turn routes on. The seed applies only to a Session with no sidecar, where it is a genuinely new conversation. Reading happens synchronously at fold time through `readPersistedSelection`; an absent sidecar returns undefined, and a sidecar this build cannot parse is treated as absent rather than failing materialization.

The seat therefore shows the route a turn will actually use. A Session that has never committed a selection still starts on the remembered default, and switching requires the explicit selection that writes the sidecar. The projection remains a pure fold of a resolved seed, so replay stays deterministic.

Rejected alternative: routing the turn on the projection's displayed selection instead. That value is not reconstructable from the log, and the sidecar already carries the committed choice the log cannot express.
