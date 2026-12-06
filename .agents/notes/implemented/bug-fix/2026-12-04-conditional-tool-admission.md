# Agent Note: Conditional tools on external turns

Status: implemented

## Problem

Native conditional tools need an Agent-owned admission set; schema discovery alone cannot authorize an external call. Static global MCP pointers also cannot establish which conversation owns team task access. IPC approval ids need not equal the external Harness's projected call ids, so looking up arguments only in the Session can omit the attempted action.

## Decision

Resolve once from each external root/member turn's captured native provider/model/optional reasoningEffort. The manifest and session-bound ordinary execution share that set. Never substitute the external member configuration for native selection. Tools is optional: absence of the service or its resolve API disables registry sharing, including goal/job proxies, while ordinary provider work and independent bridge readers remain available. An available but malformed API, failed condition, schema or publication error stops the turn. Codex plan-exit instructions require a tool actually published for that turn.

The full-support baseline is DSH 0.2.2-rc.5 and Cordis 4.1.0. The optional Tools peer retains legacy ranges for limited fallback; this does not promise a complete older-host installation. Admission ownership compares Cordis's public original service identity, not its caller-scoped proxies. Removing or replacing the service cannot reuse an existing admission or acquire registry access mid-turn.

IPC captures sessionId, unique turnId, launch source and directory once per call. These fields attribute requests; they are not authorization tokens. Every Host branch rejects foreign or expired identity. Global --sessions-root connections hide and refuse the four team task tools. Other static calls retain native no-toolSet semantics: conditional tools stay denied and unconditional tools retain the normal pipeline. Managed --handoff/--session calls use the captured set, Agent, signal and driver context.

Shared registry execution carries exact arguments through AsyncLocalStorage. The reviewer reads them only for the identical Session, registered tool name and native call id; nested calls and concurrent Sessions remain isolated. The native executor and ApprovalService still decide whether a tool runs. Approval audit records retain the action without manufacturing Session tool-call events.

Close stops intake, drains accepted IPC, disposes the set once and removes only its own manifest. Cancellation still rejects execution. MCP test cleanup awaits child close, escalates termination if necessary and settles pending RPC timers before removing temporary files. Native notes calls likewise await the active-session write they own before returning. Structured success/failure content, metadata, receipts and native task projections remain intact.

## Alternatives considered

Do not infer an admission from old registry internals or silently execute conditional tools without a set. Limited fallback sacrifices registry sharing rather than weakening permissions. Do not trust the global active-session pointer for team ownership, compare transient Cordis proxies, or insert fabricated tool-call events to recover approval arguments.

## Verification

The conditional suite uses real published Tools, NativeToolExecutor, ApprovalService, Session and MCP subprocesses. It covers approval outcomes, model-review arguments and timeouts, driver ownership, stale IPC, service replacement and durable structured receipts. Full Runtime root/member entries overlap across two turns and exercise failure, cancellation, in-flight draining and absent Tools. The legacy compatibility case loads the published Tools 0.2.0-rc.2 package and confirms zero registry dispatch. Independent test processes use separate temporary roots and await their children.

Typecheck, the complete plugin Vitest suite, Host/Client builds and built Host import against the official 0.2.2-rc.5 SDK are local verification. Source tests run from the reference checkout root as documented in AGENTS.md. TOGETHER_NATIVE_SDK_ROOT optionally selects an isolated published SDK; TOGETHER_LEGACY_TOOLS_ROOT selects the extracted legacy package and otherwise explicitly skips that separate compatibility case. No source edits or builds of the reference host are required. Live model calls, other operating systems and Desktop activation remain separate acceptance evidence.
