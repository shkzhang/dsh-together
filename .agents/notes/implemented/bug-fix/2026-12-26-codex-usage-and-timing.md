# Preserve Together stream timing and Codex usage

Implemented · English | [中文](2026-12-26-codex-usage-and-timing.zh.md)

## Problem

DSH measures decoding from the first nonempty delta in the saved stream to the assistant message. Together rebuilt both timestamps at settlement, so seconds of output could appear to take a millisecond. Codex also reports usage separately from items. Copying the latest report into every item could repeat a charge, replace an earlier one or miss a report received after the answer.

## Changes

The projector remembers when the first text, reasoning or tool argument fragment arrived, even when a tool holds back delivery or no client listens. It resets the time when the attempt closes. A snapshot without a positive measured interval retains complete blocks, usage and finish reason. DSH excludes its tokens from the speed calculation.

Each Codex turn collects response increments. The thread total identifies duplicate notifications. A newly delivered assistant item or native tool start consumes the pending increments once. The projector sums those increments within a step and preserves the snapshot behavior of other providers. A final answer waits for turn settlement so it can carry late usage.

Reconnect retains the turn's accounting. The existing bounded rollout reader accepts a turn total only for the same thread and turn. At settlement the collector subtracts previously delivered counters and checks that the remainder covers pending reports. Old sessions remain unchanged. A stored snapshot without a first fragment time cannot establish historical speed.

## Handoff card timing

Opening a step at the first live fragment exposed an ordering issue in handoff summaries. The card used to commit its call before streaming its arguments. The projector queued those fragments behind the call, then opened an empty step on release. The summary now streams the argument fragments first and settles the call and result together, keeping the following step number stable.

## Verification

The projector tests reopen the saved rows through the strict DSH reader. Protocol tests cover duplicate, late and previous-turn notifications, an incomplete rollout and a connection lost between usage and item delivery. An offline replay with DSH session statistics measured 50 tokens per second for 15,000 tokens over 300 seconds of simulated decoding, excluding tool waits.
