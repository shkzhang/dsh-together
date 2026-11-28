# Agent Note: Separate approval triggers from model review

Status: implemented

English | [中文](2026-11-26-approval-trigger.zh.md)

Native mode takes the approval request from the Harness, following T3 Code’s use of Codex `on-request` and its server approval handlers. DSH remains the answerer so its rules apply before model or human review. Adapters keep their existing sandbox and permission modes; an adapter without a restricted sandbox does not gain one through trigger selection.

Unclassified registry tools require DSH approval in either mode, including calls relayed from an external Harness; the share switch only exposes the tool. Native exemptions apply to host-governed global definitions, not to same-name scope overrides. A registry guard requires permission for this execution before dispatch, even if a pre-execute listener short-circuits with allow.

Proactive mode additionally reviews side-effectful native tools the host would allow, without inferring read-only behavior from shell command names. Review cannot override a host denial, cancellation, or a session that cannot request approval. Only an exact tool grant exempts an unclassified tool from review, after deny rules; reviewer errors cannot grant execution.

An existing settings document without a trigger retains proactive review. An absent file starts in native mode; corrupt settings retain proactive review without initial allow-list grants.
