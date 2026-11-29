# Agent Note: Keep outgoing instruction diagnostics outside model history

Status: implemented

English | [中文](2026-11-28-outgoing-instruction-traces.zh.md)

External adapters report the submitted message text and separately delivered DSH instructions. Attachments contribute metadata only. The debug setting controls a separate local archive indexed by session and turn. A native tool event would inject a synthetic invocation into model history; the Chat node extension shows disclosures after the opening user message without such an event or a host patch. An open turn refreshes its local record until the turn closes. Records exclude the external Harness’s existing session history, the provider’s final system prompt, and tool results. Disabling debugging stops new writes without erasing previous records.
