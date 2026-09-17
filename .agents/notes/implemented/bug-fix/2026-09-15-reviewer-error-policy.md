# Agent Note: Approval failure policy retains the request reason

Status: implemented

English | [中文](2026-09-15-reviewer-error-policy.zh.md)

## Problem

Reviewer exceptions became an absent verdict, losing the service diagnostic and always escalating. Looking up the latest review after an asynchronous decision can attach a concurrent request’s rationale.

## Decision

The saved onError choice is ask, deny, or allow; ask preserves the previous default. Service failures and invalid responses retain their reason. Valid denials and cancellation never use the failure grant. authorize returns the decision and reason together. Native approval denials inject a reason through the existing agent input path; direct tool gates return the reason in their denial. A direct gate that reaches human approval marks its exact request so the reviewer does not run a second time.

## Alternatives considered

**Always ask on failure** discards the user’s requested unattended policy. **Treat every refusal as a service error** can turn a valid denial into a grant. Only transport, service, timeout, and response failures use onError.

## Consequences

The permission form keeps explicit Save semantics. Unit tests cover all choices, valid denial, reasoning-only responses, cancellation, and concurrent reasons; Loader tests verify activation. No permission policy is changed until the user saves it.
