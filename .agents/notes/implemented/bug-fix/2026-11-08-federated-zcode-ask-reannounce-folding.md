# Agent Note: one ZCode ask, one answer — a re-sent frame folds into the decision already given

Status: implemented

English | [中文](2026-11-08-federated-zcode-ask-reannounce-folding.zh.md)

## Cause

The app server re-sends an unanswered interaction instead of waiting in silence: its protocol core writes the same `{method, params}` again under a fresh transport id after one second, then two, four, eight, and every ten seconds until the client answers. `ZcodeAppServerClient` treated every frame as a new ask.

For `interaction/requestUserInput` that opened a second DSH question for one ZCode ask. Pending interactions compete for one composer takeover per Session, and the later copy won, so the visible card was replaced — resetting a choice the user had already started — and the earlier copy outlived the answer: once the visible copy was submitted, the older one re-appeared until it was closed by hand. A closed question also answered the product with an error frame, which fails the ask tool and invites the model to ask again.

For `interaction/requestPermission` the in-flight fold already existed; a frame that landed after the decision settled still opened a second approval prompt.

## Decision

`ZcodeAppServerClient` folds every frame of one interaction into one answer. User input folds on the interaction's request id. Permissions fold on the request id once settled and, while open, on the call they govern — the product can re-ask one call under a fresh request id while the first ask is open, and both frames are one decision. A settled answer stays readable for 30 seconds, because a frame already on the wire can arrive after the answer went out; an ask the client has not received a frame for is unaffected.

A question the user closes now replies the product's own `{"action": "cancel"}` result rather than an error, so closing a question withdraws it instead of failing the ask tool.

## Verification

Unit tests drive the real client over a scripted stdio pair: one user-input ask re-sent as two frames produces one answerer call and two equal replies; a frame pushed after the answer reuses the settled answer; a closed question replies `cancel`; a permission re-sent with the same request id reuses the settled decision, while the same call under a fresh request id walks the approval chain again. The full plugin suite, typecheck and build pass.
