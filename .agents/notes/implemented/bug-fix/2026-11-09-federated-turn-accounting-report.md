---
kind: bug-fix
date: 2026-11-09
status: implemented
---

# External turns publish their own route capacity

## Problem

A federated turn left the composer context meter hidden and the statistics panel
without token totals. Both surfaces read Host projections: the meter needs
`contextPressure` (a numerator from a usage sample plus a denominator from a
`request/context` row), the statistics panel needs `tokenUsage` and
`sessionStats`.

`request/context` is written by DSH's own agent loop when it makes a model
request. An external leg makes none: the product keeps its own agent loop and
resolves capacity inside its own catalog. So the denominator never existed, and
`contextOccupancy` — which requires both a pressure value and a window —
returned null and hid the meter entirely. Nothing was misconfigured; the row
simply had no producer.

## Decision

Each product reports its route capacity as an `accounting` event, and the
projector writes it as the `request/context` row for that leg. Which event is
the source depends on where the product keeps the number:

- **Claude Code** settles it in `modelUsage` on the SDK result, the only place
  the SDK publishes a window. A turn can use several models, so the largest
  advertised window wins: the pressure numerator is whole-request, and pairing
  it with a narrower model's window would overstate occupancy.
- **Codex** reports it on `thread/tokenUsage/updated` as `modelContextWindow`
  (or `model_context_window`), read from the root, `last`, or `total` member.
- **ZCode** reports nothing per turn. Its endpoint registry — the file this
  plugin already reads for reasoning levels — carries
  `config.properties.contextWindow` on each `modelMatch` rule, so the catalog
  row carries the window and the turn publishes it before the first leg. A
  model the registry does not name keeps no window, which leaves the meter
  hidden for that route rather than publishing a zero denominator.

The projector writes the row once per route change, not once per step, and only
when a window is known: a row without one cannot help the projection and would
only enlarge the transcript. It also keeps its own record of the last row it
wrote, because the Session fold may not have caught up with the row just
appended and would otherwise repeat it on the following Step.

## Consequence

The meter and the statistics panel work for external turns with no change to
either client surface: they read the same projections a DSH turn feeds. The
window is per route, so switching models inside one turn moves the denominator
with the numerator.

A product that reports neither a per-turn window nor a catalog one still leaves
the meter hidden. That is the correct outcome — an occupancy reading without a
capacity would be a fabricated percentage.
