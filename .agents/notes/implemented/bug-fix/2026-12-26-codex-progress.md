# Separate Codex progress from the final answer

Implemented · English | [中文](2026-12-26-codex-progress.zh.md)

## Problem

Codex can send several items within one DSH step. Together kept one phase for the entire step, so the closing answer could include earlier progress when copied. Separate narration before tool calls also stayed on screen when Chat kept all replies visible.

## Behavior

The projector identifies explicit Codex commentary before combining the items. Each text item streams at its own block index. When the step also contains a tool call or reply text, the projector stores progress in `source.replayState.codexProgress` with each native ID and original block index. The normal message retains the answer, reasoning, tool calls and usage. A step with only commentary keeps its text so an interrupted or incomplete answer remains readable.

Together registers a `conversation.chat.node` with `groupTree: 'process'`. DSH controls folding, expansion and interruption. The node uses the first visible stream fragment or the first visible saved event, placing progress between the disclosure and the corresponding reply or tool. The ordering depends on the host's disclosure offset of −0.1 and immediate tool advertisement. Recheck the ordering tests if those change.

Reconnect includes saved progress IDs. Full transcript export restores the original item order. The handoff digest and Chat copy action use the reply alone. Older records without these annotations keep their original presentation. No session migration or global preference change is required.

## Verification

Projector and protocol tests cover strict restore, tool pairing, usage, mixed phases and interrupted output. Chat tests exercise the DSH conversation assembler, process membership, live settlement order, reopening, copy text and legacy records. The change is scoped to the Codex route.
