# Consume only a confirmed member completion before waking the lead

Implemented · English | [中文](2026-12-30-consume-read-member-notices.zh.md)

The [idle wake check](2026-12-29-queued-external-wake.md) delivers pending reports and completions. An external lead can also read a completed member's output before its own turn ends. Waking for the same result twice wastes a turn, but removing every notice from that member can lose a separate report or another turn's result.

The host notice lacks a child turn number. Together matches the sender and closing text against a completed child turn, rejects ambiguous history, and records the single pending message ID in tool metadata. A verified receipt must carry the full rendered page back on the lead's stream. Pages must cover the output from offset zero to the end without gaps within one lead turn. Only successful completion of that external turn removes the original notice by ID. Missing receipts, truncated output, non-text deliverables and cancellations leave it pending.

`tests/steering.spec.ts` exercises both completion orders, paged and partial reads, independent reports, repeated text, cancellation, and hosts with or without a notice stop reason. The tests simulate the external provider; they do not verify a live Desktop session.
