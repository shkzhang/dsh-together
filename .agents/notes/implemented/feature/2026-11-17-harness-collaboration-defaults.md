# Agent Note: Harness collaboration defaults

Status: implemented

English | [中文](2026-11-17-harness-collaboration-defaults.zh.md)

## Problem

Cross-Harness work needs consistent workspace, handoff, permission, and delivery guidance without replacing each product's native instructions. A shared prompt alone cannot express instructions for one Harness. Model defaults also need the native product catalog rather than the automatic reviewer's unrelated provider catalog.

## Decision

The shared English environment prompt defaults on only when its preference is absent. Explicit disabled state, empty text, and user-authored text remain authoritative. Each Harness has an independent addition; shared text precedes that addition, and either can be disabled without disabling the other. DSH uses its system-prompt section, Codex and Claude use their existing instruction additions, and ZCode uses turn context because it has no system-message option. No native identity or instruction file is replaced.

The settings page shares one confirmed document and sends field-level patches. Prompt editors keep unsaved drafts across tabs and failures. Model defaults reuse the conversation selector's native catalog loader; discovery errors retain configured values. Reviewer configuration keeps its independent explicit-save behavior.

Delivery uses the current agent's registered `present` tool and the normal DSH execution pipeline. The manifest is written before the external provider starts. An unavailable delivery tool is not advertised; an optional-sharing preference does not disable automatic delivery. Remote SSH MCP servers are not automatically attached. Explicit provider launch support and user-owned MCP configuration remain untouched; the [provider translation and remembered-selection decision](../architecture/2026-09-21-federated-harness-mcp-injection-and-selection-memory.md) still owns those mechanisms.

## Alternatives considered

**Replacing native system prompts or instruction files** would erase product identity or affect unrelated conversations. Additions retain product ownership and remain editable in DSH.

**One prompt switch for all additions** would prevent Harness-specific guidance when shared instructions are off. Independent switches make that choice explicit.

**Continuing automatic remote-workspace attachment** would expose tools beyond the requested collaboration defaults. Removing that automatic step preserves explicitly configured native servers without rewriting user files.

## Consequences

The prompt adds context tokens by default; users can shorten or disable it. ZCode receives equivalent text in turn context, not a system role. Settings apply on the next turn, while provider enablement still requires Host reload. Existing native MCP configuration is not cleaned up automatically. Ordinary code edits do not require delivery cards.

## Verification

Offline tests exercise prompt defaults and composition, legacy opt-outs, partial HTTP saves, native catalog selection, retained drafts, failure retries, scoped delivery execution, unavailable delivery, and absent automatic remote launch. The prompt text has an owner-local snapshot. Typecheck and plugin build are separate from production activation; live model and official Desktop visual acceptance are not performed by these tests.
