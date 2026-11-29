# Agent Note: Redirect a running ACP prompt on interjection

Status: implemented

English | [中文](2026-11-29-acp-interjections.zh.md)

## Problem

The managed ACP adapter never registered a steering sink. DSH could queue an interjection during an Antigravity run without sending it to the native session.

## Decision

Use ACP cancellation and wait for the current prompt response before sending the pending interjection on the same connection and native session. Do not send concurrent prompts or restart the session for steering. An unanswered cancellation ends the run without marking the pending interjection as sent.

## Consequences

The cancelled prompt retains its recorded output. Its outstanding approval or form cannot authorize the continuation. The continuation gets distinct tool call IDs even when the native agent reuses IDs. Keyless protocol tests cover the shared driver across the five products; they do not establish the behavior of an installed CLI.
