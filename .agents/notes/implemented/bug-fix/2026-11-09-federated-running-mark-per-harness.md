# Agent Note: the running indicator names the active Harness

Status: implemented

English | [中文](2026-11-09-federated-running-mark-per-harness.zh.md)

## Background

DSH's running row has one indicator: the whale tail rendered by `RunningStatus` in `@deepseek-ai/dsh-client-ui-chat`, whose animation is a 60-frame APNG used as a CSS mask (`running-whale@2x.png`, 28×28, 50ms per frame), enabled under `@supports (mask-mode:alpha)` + `prefers-reduced-motion:no-preference` + `forced-colors:none` and otherwise falling back to a static SVG stroke.

It carries no slot and no product identity. The consequence: after switching to Claude Code, Codex, or ZCode, DSH still shows the "deep diving" whale while the turn is actually waiting for an external Harness to run commands — semantically wrong.

## Decision

Add a decoration layer on the plugin side instead of changing upstream, following this repository's rule that adaptation comes before upstream edits.

**Identify the whale, not its container.** Only that one package references the whale asset, yet the same whale appears in two places in the user's screenshots: the running status row (`[class*="runningIcon"]`, holding both the animated mask `runningWhaleAnimated` and the static SVG) and the left edge of a tool row (which draws the same whale itself). So `findWhales` follows two leads:

1. the running indicator's class names `[class*="runningWhale"]` / `[class*="runningIcon"]`;
2. the whale's own path prefix `M8.844 13.742` — geometry is identity that does not change with its container.

The two are deduplicated and merged, so a different container still matches.

The layer resolves its own `data-conversation-content` ancestor through a hidden composer anchor. Observation, polling, and restoration stay inside that conversation and exclude nested conversations. There is no document-wide fallback: a missing conversation anchor leaves the original indicator intact. Parallel panes and embedded Team members therefore cannot replace or restore each other's marks.

**Hide, do not remove.** DSH re-renders that subtree itself, so removing children fights its reconciliation. The elements drawing the whale get `data-federated-run-hidden` and `visibility: hidden`, and the mark fills the same 14px box absolutely. A bare SVG in a tool row is hidden the same way, with the mark pulled back over the space it still occupies by a negative margin, so the row's text does not shift.

The critical detail: **never put `visibility: hidden` on the indicator box.** On the box it also hides the injected mark (`visibility` inherits to children), which shows up as "nothing appears".

**The two placements need opposite geometry, and the layer must state which one applies.** The first version had CSS infer it from whether the mark's neighbour was a hidden whale: absolute fill inside the box, a negative margin to reclaim the slot behind a bare SVG. That margin rule also matched inside the box, pushing the mark left of the box, and the box's own `overflow: hidden` clipped it away — so the running row showed **no icon at all**, which is the regression the user reported.

The fix is `data-federated-run-place="box" | "in-place"`, written by the layer when it creates the mark; CSS dispatches on it and never infers from neighbours. `tests/run-placement.spec.ts` ties "the mark is inside the box" to the declared placement, because asserting existence alone misses exactly this kind of invisibility.

**A tool row's whale is redrawn in place.** Even outside the box the sibling approach does not hold: that row is a flex line, so a new node inherits its `gap` — measured at 6px of drift, with the row's text moving with it. Instead the row's own `<svg>` has its contents replaced with the Harness's glyph, leaving the element, its position, and its size untouched. Routing back to DSH restores the original innerHTML from a WeakMap.

**External Harnesses reuse the selector’s product icons.** Preserve each SVG’s viewBox when fitting it into the host glyph’s box. Settings previews and live marks share the same motion styles; reduced-motion preferences leave the logo static.

**A DSH turn stays as shipped.** The whale is DSH's own mark, so replacing it would only lose the product's own animation; `harness === 'dsh'` restores the original whale.

## Structure

- `src/client/runMarks.ts` — the shared product SVGs and `runMarkSvg()`
- `src/client/RunMark.tsx` — the mark wrapper, `RUN_MARK_ATTRIBUTE`, `isRunMarkFor()`
- `src/client/RunMark.module.css` — sizing, both placements, the three keyframes
- `src/client/runMarkDom.ts` — DOM-only `findWhales` / `replaceWhale` / `reconcileWhales`, free of React so it is directly testable
- `src/client/HarnessRunLayer.tsx` — mounted in the `conversation.input.left` seat from `FederatedLayers`. The observer checks changed indicators and newly inserted subtrees in its own conversation. A one-second sweep also finds bare SVGs by geometry. Repeated checks reuse the existing mark.

## Failure modes

The whale anchors are internal upstream class names and path data, not public API. If upstream renames them or changes the whale's path, this layer finds nothing — **the mark simply does not appear and the running row stays as shipped**; nothing throws and the layout is unaffected. Unmounting the layer restores only its own conversation's hidden elements.

## Verification

`tests/run-layer.spec.ts` and `tests/run-placement.spec.ts` cover both placements, restoration, and conversation isolation. `tests/run-layer-ui.spec.ts` covers the selected motion reaching the running mark.
