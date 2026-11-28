# Agent Note: Keep outgoing instruction diagnostics outside model history

Status: implemented

English | [中文](2026-11-28-outgoing-instruction-traces.zh.md)

External adapters report DSH instruction text where they submit it. The debug setting controls a separate local archive indexed by session and turn. A native tool event would inject a synthetic invocation into model history; the conversation's `turnTail` slot can show the same disclosure UI without such an event or a host patch. Trace records exclude user input, imported history, and tool results. Disabling the setting stops new writes; it does not erase previous records.
