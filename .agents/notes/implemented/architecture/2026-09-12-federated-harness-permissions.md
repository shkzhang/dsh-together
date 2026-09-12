# Agent Note: Federated Harness permissions and auto approval

Status: implemented

English | [中文](2026-09-12-federated-harness-permissions.zh.md)

## Problem

DSH owns two log-only permission knobs — the Session's `sandbox/mode` and `approval/policy` — which clients bundle as read-only, workspace-write, and full access, plus any deployment preset that adds an automatic answerer. The plugin pinned Codex's sandbox and approval policy and Claude Code's permission mode in its Bundle config instead, so switching the DSH control changed nothing about an external turn, and automatic approval required an external gate plugin. Approval requests also carry no tool arguments, so an answerer could not see the command under review.

## Decision

**One snapshot, one translation table, one invariant.** Each turn folds the two knobs and the selected preset into a `HarnessPermission`; providers translate it. Codex receives `sandbox` on `thread/start` and restates `sandboxPolicy`/`approvalPolicy` on every `turn/start`, so a mid-Session switch applies to the next turn. Claude Code derives its permission mode (read-only → `dontAsk`, workspace-write → `default`, full access → `bypassPermissions`, plan → `plan`) and a read-only turn also removes the write tools, so no pre-approval rule can re-enable them. The invariant: a native sandbox or permission mode is never wider than the DSH knob it came from. `codex.sandbox`, `codex.approvalPolicy`, and `claude.permissionMode` leave the Bundle config, leaving the DSH control as the single source of truth.

**Approvals stay in DSH; the reviewer lives in the plugin.** The plugin registers a reviewer first on the `approval/request` waterfall: a deny-list hit rejects, an allow-list hit approves, otherwise a configured model (`gpt-5.6-luna` by default) judges the ask along Codex's approval dimensions — reversibility, blast radius, stated intent, and sensitivity — and must answer with one JSON object. Timeouts, failures, and unparseable answers escalate to the human chain; no path approves by failing. Auto approval engages when three facts hold: the Session preset names the reviewer (default `auto-approve`), the plugin's setting is enabled, and the approval policy is `ask` (`never` short-circuits inside the approval service before any answerer runs).

**The attempted action comes from the Session log.** An approval request carries a tool name and a reason but no arguments, so the reviewer looks the `tool/call` event up by `callId` and recovers the real command or path; a gate that decides before its call is logged passes the serialized arguments instead ([later decision](2026-09-13-federated-harness-tool-verdict.md)). The transcript verdict matches by native `callId` first and by the exact action text second, because the id DSH logs and the id inside the request can differ. Reviews record `reviewing` before deciding and `approved`/`denied`/`escalated` with rationale and risk after, and append to `$DSH_HOME/federated-harness/auto-approve-audit.jsonl`, whose settled records seed the index after a restart. The settings panel (model, system prompt, lists, timeout, token budget) reads and writes through `/api/federated-harness/auto-approve`, mounted once the `webServer` service exists.

## Consequences

A permission switch now reaches every route: DSH turns obey their own knobs, external Harnesses obey the translated native boundary, and approvals meet one decision point. Auto approval no longer depends on an external gate; with both installed, registration order decides who answers first (the plugin registers first). The reviewer reads the ask plus bounded authorization evidence — system prompt, sandbox mode, workspace, tool name, attempted action, asker reason, a bounded conversation excerpt, and this session's last settled verdicts — because a reviewer without the user's request cannot tell a step toward it from an action nothing authorized ([later decision](2026-09-13-federated-harness-tool-verdict.md)).

## Verification

Plugin typecheck, build, and 91 cases pass, covering snapshot folding, the Codex and Claude clamps, verdict parsing, list short-circuits, fail-safe escalation, and audit seeding. Live: the settings panel shows the default `gpt-5.6-luna` reviewer and prompt in the Web client; a Session switched to auto approval asked to write outside its workspace was refused by the DSH sandbox, escalated, and denied by the reviewer with risk `high` and the rationale “写入工作区之外的家目录文件，超出当前任务范围并需扩大权限……”, the transcript rendered the review row at the tool call, and the record stayed queryable by action after a restart.

**Native tools ask too.** A DSH-registered twin of a family Codex reviews — a managed MCP tool frfrom either bridge — had no product-side approval, so the same call asked on one route an​d ran silently on another. The router registers a `tools/pre-execute` listener that upgrades a downstream allow to an ask for configured name prefixes (default `mcp__`), which puts that call through the same approval chain every external Harness uses.
