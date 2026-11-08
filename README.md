本地适配版支持官方 DSH 0.2.0-rc.2；通过插件依赖声明和公开扩展接口加载，无需修改 DSH 或 Desktop。

---
description: "Install a DSH Session router that continues work through native Codex or Claude Code sessions while DSH remains the shared transcript and client display center."
kind: "package-bundle"
---

# dsh-federated-harness

English | [中文](README.zh.md)

## Summary

Install `dsh-federated-harness` when one DeepSeek Harness Session must switch between DSH, Codex, Claude Code, and ZCode without reducing every product to a third-party model API. The `/harness` command selects the Harness and `default` or `plan` mode for the next turn. Codex, Claude Code, and ZCode retain native sessions, settings, tools, MCP integrations, approvals, and questions, while their assistant and tool activity becomes standard DSH Session events. Connected DSH clients therefore share one durable chat timeline and interaction UI.

## Table of Contents

- [Use this Bundle](#use-this-bundle)
- [Understand the Implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-bundle"></a>
## Use this Bundle

Use this Bundle in a DSH Profile that provides the normal Session, agent-loop, commands, subprocess, and desired interaction and client services. Loading the Bundle registers the router; Codex or Claude Code starts only when an external turn is selected.

### Install

Install a local checkout into a Profile, inspect the composed row, and start the Profile:

```sh
dsh plugin --profile web add /absolute/path/to/dsh-federated-harness
dsh --profile web --dump-config
dsh --profile web
```

Remove it with `dsh plugin --profile web remove dsh-federated-harness`. The package pins `@openai/codex@0.153.4` and `@anthropic-ai/claude-agent-sdk@0.3.263`; the official packages select their matching native platform payloads. ZCode has no standalone CLI distribution: the provider drives the `zcode.cjs` agent core bundled inside the installed ZCode desktop app, so routing ZCode turns requires that app installed and signed in, and the provider probes the standard bundle locations (`GLM_BINARY_PATH` or `zcode.binary` names another copy).

### Select a Harness and mode

Run one of these commands from the DSH composer. The selection applies to the next accepted turn in that Session and survives Host restarts through a workspace sidecar.

```text
/harness
/harness codex default
/harness claude plan
/harness zcode plan
/harness codex default gpt-5-codex
/harness claude plan claude-sonnet-4
/harness codex default gpt-6-astra high
/harness dsh default
/harness codex gpt-5-codex high
```

The mode is optional: `default` and `plan` are a closed vocabulary, so a command that names a model directly (`codex gpt-5-codex high`) keeps the session's current mode instead of resetting it. Use `@native` as the model argument to clear an explicit external override and return to the provider's native default.

The Web client replaces the composer model seat with a federated selector: one chip carries the active Harness mark, model, and reasoning effort, and the card it opens holds one brand-marked button per Harness and that Harness's models below. Every model row shows its own brand mark, its display name, the level its slider currently points at, and an inline slider over the effort levels that model advertises. Clicking a Harness changes only the card's local preview; it does not submit a route change. Clicking a model row commits the previewed Harness with that model — the session's mode always rides along unnamed, so the pick keeps the current mode and never re-cements it as the new-conversation default — while releasing or confirming an effort slider commits the previewed Harness, model, and effort together. Closing the card or pressing Escape discards an uncommitted preview. The selector submits the same `/harness` command, so command and UI changes converge through the Session projection. Plan mode has no switch here by design: the composer's own plan trigger owns it for DSH and every external Harness alike (a `plan/mode` event moves the seat's mode the same way `/harness <harness> plan` does), so the plan UI — composer placeholder, plan chip, review flow — stays the shipped one instead of a parallel selector state.
When switching to another external Harness without an explicit model, the router selects that provider's `defaultModel`, or its first configured model when no default is set. `@native` clears the current external override.

External model rows come from the product interface: Codex models are read from `model/list` on its app server, Claude models from the Agent SDK `supportedModels()` call, and ZCode models from the endpoint registry the desktop app caches — models of personal providers configured inside ZCode are offered with a qualified id (`sub2api/glm-5.3`), and a plan bridge re-exposes each authenticated official plan as a selectable row (`bigmodel-coding-plan/GLM-5.3-Flash`) with its own endpoint and key read live from the product state, so switching plans happens in the DSH selector without opening ZCode. Gateway plans whose endpoints reject static keys (the trial plan) stay desktop-only. Every row carries the reasoning effort levels that model advertises, and `/harness <harness> <mode> <model> <effort>` sets one explicitly. The catalog caches for five minutes, and the card's refresh action probes it again. ZCode sends the chosen row to the turn as the protocol's `modelSelection`, personal provider rows included.

A Session hands off to a product only when the route changed or that product has no native session yet, and only when the Session already holds conversation worth carrying: the first message of a brand-new Session is forwarded like any other. Later turns are forwarded as the user's own message, so the product keeps its own conversation instead of re-reading a handoff document every time. Images attached in the composer travel with the turn: Codex receives inline image input, and Claude Code receives base64 image blocks. Every collected image is also saved as a file under the Session's handoff directory (`attachments/<content-hash>-<name>`), and the prompt names the absolute paths — a harness whose work produces documents gets both the inline image to look at and a file to copy into the workspace, instead of hunting the disks for the original.
The native-session binding is persisted the moment the product owns its session — right after thread creation or resume, long before the turn settles — so a turn that ends in a product error or an abort still leaves the resume handle behind. The message after a failed external turn continues the same native session instead of triggering a handoff to a fresh one.
A message sent while an external turn is still running reaches the product's own same-turn input rather than waiting for the next step: Codex takes it through `turn/steer` on the active turn and Claude Code through the streaming query input. That message leaves the DSH inbox and appears in the transcript where it was sent, and one turn stays one turn. When the product refuses it — the turn settled first, the turn kind takes no same-turn input, or the Harness is ZCode, whose headless turn takes no mid-turn input at all — the message returns to the inbox and runs as its own turn, so no input is lost.

`/harness` or `/harness status` reports the active selection, enabled providers, native session bindings, handoff path, and advertised capabilities. Plan mode is one state across every Harness: a plan selection — for DSH or an external product — drives the built-in DSH plan UI (composer placeholder, plan chip), each external product receives its own native plan behavior per turn (ZCode's resumed sessions get the mode restated through `session/setMode`, so leaving plan never keeps running plan), and a native `/plan` or plan review moves the seat and routing back the same way. Leaving plan also follows the product's own exit: a successful native plan-exit call (Claude Code's `ExitPlanMode`, ZCode's `exit_plan_mode`) logs the official `plan/mode` inactive event, and every seat — composer UI, sidecar routing, the next turn — follows it without teaching the model any DSH-side tool. Codex drives plan through the collaboration mode the runtime restates and has no native exit signal, so a Codex plan turn offers the bridged `dsh_tool_exit_plan_mode` (no settings switch needed) and the turn prompt names it: its model submits the plan through DSH's own review flow, and the approval leaves plan mode the same way. DSH plan turns additionally require the Profile's plan-mode plugin.

### Automatic approval failures

The permission settings panel saves the reviewer’s `onError` policy explicitly: `ask` requests human approval (the default), `deny` rejects and returns the service diagnostic to the Harness, and `allow` grants the action. This policy handles service errors, timeouts, missing reviewer services, and unusable responses; a valid model denial stays denied. Cancellation always withdraws the action. Review records retain the original diagnostic, and concurrent requests keep their own reasons. Denials entering through the approval waterfall inject the reason into the owning agent’s next-step input; external Harness routes use their existing same-turn input forwarding.

### Configure the Bundle row

The Bundle inserts row `federated-harness`. A later Profile patch can replace that row and supply deployment settings:

```yaml
- id: federated-harness
  name: dsh-federated-harness
  config:
    newConversation:
      harness: dsh
      mode: default
    handoffRoot: .dsh/handoffs
    maxHistoryMessages: 200
    handoff:
      mode: auto
      summaryBudgetTokens: 8192
    modelProbeTtlMs: 300000
    modelProbeWarmup: true
    codex:
      enabled: true
      effort: high
      models:
        - id: gpt-5-codex
          name: GPT-5 Codex
          description: Coding model exposed by the configured Codex account
      disposeGraceMs: 3000
    claude:
      enabled: true
      effort: high
      models:
        - id: claude-sonnet-4
          name: Claude Sonnet 4
          description: Coding model exposed by the configured Claude Code account
      disposeGraceMs: 3000
    zcode:
      enabled: true
      models:
        - id: GLM-5.3
          name: GLM-5.3
          description: Account-level model of the signed-in ZCode installation
      disposeGraceMs: 3000
```

| Field | Default | Meaning |
| --- | --- | --- |
| `newConversation.harness` | `dsh` | Initial Session route: `dsh`, `codex`, `claude`, or `zcode` |
| `newConversation.mode` | `default` | Initial collaboration mode: `default` or `plan` |
| `defaultHarness` | — | Accepted alias for `newConversation.harness` |
| `defaultMode` | — | Accepted alias for `newConversation.mode` |
| `handoffRoot` | `.dsh/handoffs` | Absolute or workspace-relative owner of handoff and state files |
| `maxHistoryMessages` | `200` | Maximum prior DSH model-history messages copied into one handoff |
| `modelProbeTtlMs` | `300000` | Milliseconds a probed native model catalog stays fresh |
| `modelProbeWarmup` | `true` | Probe every enabled catalog once during plugin load |
| `handoff.mode` | `auto` | Handoff strategy: `auto`, `summary`, `notes`, or `minimal` |
| `handoff.summaryBudgetTokens` | `8192` | Token budget one handoff brief may occupy |
| `handoff.summaryTurnTimeoutMs` | `120000` | How long the source-side summarization turn may run |
| `handoff.notesFreshnessMs` | `1800000` | Age at which notes stop carrying an `auto` handoff alone |
| `handoff.transcriptTailKiB` | `256` | Tail cap of the exported plain-text transcript |
| `handoff.envelopeCapKiB` | `256` | Whole-envelope cap; brief and notes are trimmed to fit |
| `handoff.injectUnifiedSkill` | `false` | Materialize the handoff-protocol skill into each harness's skills directory |
| `handoff.injectNotesSkill` | `true` | Materialize the notes skill (dsh_notes_* usage) into each harness's skills directory |
| `codex.enabled` | `true` | Register Codex when the subprocess service is available |
| `codex.model` | native setting | Optional non-empty native model override |
| `codex.effort` | native setting | Optional native reasoning effort override |
| `codex.models` | `[]` | Models shown by the Web Harness selector |
| `codex.env` | `{}` | Explicit environment overlay after DSH credential scrubbing |
| `codex.home` | user default | Isolated `CODEX_HOME` for managed processes; DSH keeps its own threads, so another Codex client never blocks a turn |
| `codex.attachedOwner` | `true` | Ask the Codex client that already owns a thread to run the turn over its local IPC router, so DSH keeps writing without a second writer |
| `codex.stallMs` | `60000` | How long the app-server may stay silent mid-turn before DSH reads the turn record |
| `codex.streamAttempts` | `3` | Failed record reads in a row that mean the Codex stream is lost rather than quiet |
| `codex.recoverDeadlineMs` | `600000` | How long a reconnected app-server may follow one turn record before the turn reports the stream as lost |
| `codex.recoverPollMs` | `1000` | Wait between turn-record reads while reconnecting |
| `claude.enabled` | `true` | Register Claude Code when the subprocess service is available |
| `claude.model` | native setting | Optional non-empty native model override |
| `claude.effort` | native setting | Optional native reasoning effort override |
| `claude.models` | `[]` | Models shown by the Web Harness selector |
| `claude.env` | `{}` | Explicit environment overlay after DSH credential scrubbing |
| `zcode.enabled` | `true` | Register ZCode when its agent core is found on this machine |
| `zcode.models` | `[]` | Fallback model rows for the Web Harness selector when the endpoint registry is unreadable; ZCode picks its model at the account level |
| `zcode.env` | `{}` | Explicit environment overlay after DSH credential scrubbing |
| `zcode.binary` | probed | Absolute path of the bundled `zcode.cjs` when the installed app is elsewhere |
| `zcode.home` | `~/.zcode` | Root of the ZCode installation (or `ZCODE_HOME`), where the session database and cached endpoint registry live |
| `zcode.dbPath` | `~/.zcode/cli/db/db.sqlite` | ZCode session database, when the installation keeps it elsewhere |
| `*.disposeGraceMs` | `3000` | Grace between managed process termination tiers |

Use `newConversation` as the unified default object. When both forms provide a value, the corresponding `newConversation` field takes precedence.

An external default must have its provider enabled. The Profile must provide `ctx.subprocess` before an external provider becomes selectable. Native authentication, product homes, settings, project instructions, Skills, and hooks remain product-owned; this Bundle does not copy or rewrite them. The one MCP exception is the remote bridge: a turn inside a dsh-remote-ssh mirror workspace always carries the remote MCP server — Codex through `-c mcp_servers.*` argv overrides on every spawn including recovery, Claude Code through the SDK's `mcpServers` option, ZCode through a workspace-level `.zcode/config.json` entry merged before the session starts and auto-connected by the product. When DSH Desktop hosts the plugin inside Electron, that ZCode entry also carries `ELECTRON_RUN_AS_NODE=1` so an external stdio client can execute the Electron helper as Node; terminal-hosted DSH leaves the environment absent.

A Codex app-server that stops answering mid-turn is recovered instead of waited on. DSH reads the thread record the app-server still serves, publishes the facts the Session never received, and settles the turn when that record already ended; when the reads themselves fail, a fresh app-server resumes the thread and follows the record to its end. Disposing the plugin interrupts and terminates every turn it still drives, so quitting DSH stops the bound conversation. A resumed thread publishes what happened while DSH was away before the next turn adds to it, which keeps the Codex transcript and the DSH Session the same story.

### Handoff between Harnesses

Switching the Harness mid-conversation writes a bounded `dsh.handoff.v2` envelope (schema `dsh.handoff.v2.json`) plus a tail-capped `transcript.md` export into the Session's handoff directory. Four strategies pick what the envelope carries; the settings page (Settings → Harness settings → Harness handoff) can switch them live, and the Profile `handoff.mode` field is the deployment default:

- `summary` — before the switch, the previous harness receives one short English summarize prompt on its own bound session (never a copy of the context) and its answer becomes the handoff brief. The whole summarization turn projects into DSH as a single `federated_handoff` tool card whose arguments carry the prompt and whose result carries the summary, streaming while it writes.
- `notes` — the envelope carries the cross-harness notes the harnesses maintain through the `dsh_notes_write` MCP tool (capped at 64 KiB, rewritten compactly, not appended); a fresh notes file carries the handoff on its own.
- `minimal` — pointer plus the newest input only; the target pages the exported transcript through the `dsh_context_read` MCP tool (or its own file tools) and picks its own context.
- `auto` — fresh notes, otherwise the previous harness's summary.

Every handoff also carries `projectNotes`: a bounded 4 KiB excerpt of the workspace's project-level notes with the full file path, `bytes`, and `truncated`. One workspace's project notes are shared by every conversation in it, so a target harness starts from the workspace's durable decisions instead of reading the file first; the prompt names the path for the content beyond the excerpt, and a notes edit changes the memo key, so the next handoff quotes the newer text.

Every strategy shares one stable floor: when the configured carrier fails — the previous harness is dead, quota-exhausted, or slower than `summaryTurnTimeoutMs` — the envelope falls back to a deterministic digest built from DSH's own session log (recent user requests plus the newest assistant answer), records `fellBackFrom` and the reason, and the target turn proceeds. A failed previous harness can never block the next one. Carrier sizes are bounded by the `handoff.*` fields, so a handoff's cost never grows with conversation length: fixed file names per session, one brief capped by the token budget, one capped notes file, one tail-capped transcript.

Alongside the envelope, every carrying mode injects the federated MCP server (`dsh_federated`) and a short unified prompt into the target conversation: Codex receives the rules as `developerInstructions` on `thread/start`/`thread/resume`, Claude Code as a preset `append`, and ZCode through its native imported history while the MCP server attaches per session with session isolation. A managed skill (`dsh-federated-handoff`) is materialized into each harness's own skills directory under a managed-marker policy — a foreign file at the same path is never overwritten, and nothing is ever written into the workspace.

### DSH tool sharing

Settings → Harness settings → DSH tool sharing exposes DSH-side abilities to the external harnesses as MCP tools. A set of owned tools rides every external turn by default, listed in the auto-inject card with locked switches: `dsh_open_file` opens a workspace file in the DSH right sidebar (the tool call posts to the DSH web host, the Session's client polls it in, and the sidebar reveals the preview); `dsh_goal_update` lets the harness report goal status — `complete` ends automatic continuation with the objective met, `blocked` reports one condition persisting across rounds, `pause` requests a pause — and runs through DSH's own `update_goal` registry tool with the turn's agent, so the same authority rules a native model call runs under (open turn plus direct human input or the exact goal round) apply unchanged, and the goal service rejects `resume` from the model so only a human re-arms a stopped goal; `dsh_skill_read` returns any DSH skill's full body by name — the skill catalog a federated leg carries names skills with one description line, and this tool opens the component vocabularies and protocols behind those names; and the background-job trio lets the harness run long work in the DSH workspace without holding its turn open — `dsh_job_run` starts a command through the registry `bash` tool's background form and answers with the job id at once, `dsh_job_output` reads a job's output (optionally waiting), `dsh_job_kill` cancels one — with tool-jobs delivering the completion notice to the owning agent in-session, which wakes an idle agent and reaches the harness as its next external turn. The settings document's `materializedSkills` list names DSH skills copied into every enabled harness's own skills directory each external turn (managed-marker policy: a foreign file at the path is never touched), so a harness reads them as native skills instead of hunting for files the catalog only names. The remaining DSH tool catalog groups by its providing MCP server (`mcp__<server>__<tool>` public names): one switch shares a whole server's tools, while tools outside that namespace toggle per tool; an enabled entry is injected as `dsh_tool_<名称>` and executes through DSH's native pipeline (approvals and sandbox included). The injected handoff tools (`dsh_context_read`, `dsh_notes_*`) are listed in the auto-inject card as well — they follow the selected handoff mode and only switch with it, never by hand. `dsh_notes_read` pages a notes file by byte `offset`/`limit` (16 KiB pages) and filters whole `## ` entries with `query`, so a harness with a large notes file reads one page or one topic instead of the whole file; the native DSH tools implement the same two parameters with the same metadata head.

### What DSH clients receive

For an external turn, the router appends the accepted user message, synthetic DSH step boundaries, provider-complete assistant messages, tool calls, and tool results directly to the root DSH Session. Each append uses normal Session publication, so existing Web and mobile clients receive standard Chat and tool cards. Supported approval and question callbacks use the existing DSH interaction services.

### Files and recovery

`dsh_context_read` reads an atomic, tail-capped `context-transcript.md` snapshot prepared before each external provider turn, including the accepted user input. It is available before the first handoff and refreshes on continuation turns. The separate `transcript.md` remains the handoff snapshot described by the envelope hash; the MCP page reports which file it read. Codex MCP cards display content text or the protocol error message, retain native result metadata, and keep failed calls red. Historical federated MCP cards unwrap stored JSON envelopes for display without rewriting session logs.

An external-born Session records its protected system head inside the first opened step, before the first user message. The projector uses its actual step number and never adds another head to an existing transcript. Verify persistence compatibility after an official-runtime upgrade with `node --expose-internals scripts/check-session-replay.mjs /path/to/official/dsh`; for a Desktop ASAR runtime, use its Electron executable with `ELECTRON_RUN_AS_NODE=1`. The check uses fake providers and reloads serialized histories in separate processes without model requests.

The sidebar notes panel reads the same files in two scopes: session notes (this conversation) and project notes (the workspace). A project read resolves the workspace from the live Session's header first — exact for native and federated conversations alike — then from the workspace record that resolution persists beside the session, then from the handoff envelope, and finally from the workspace directory that holds a project notes file; the answer reports the resolved `cwd` and the `source` it came from, and a project write is refused when no workspace is resolved rather than landing in an unnamed directory.

The default paths are `.dsh/handoffs/<session-id>/dsh.handoff.v2.json`, `transcript.md`, `notes.md`, and `state.v1.json`. The envelope carries the strategy record, the bounded brief or notes, transcript facts with a content hash, complete current input, routing metadata, native bindings, and capability metadata; the fixed file set keeps the directory constant-size across any number of handoffs. The state file retains the selected Harness, mode, and one native binding per product. Writes are atomic and owner-only on POSIX systems.

If a provider fails after a native tool starts, the projector writes an error result for every unfinished tool and closes the synthetic step before propagating the failure. A completed external turn without visible assistant text is rejected. The workspace and Git state remain authoritative because native tools can change files before cancellation or failure; this Bundle does not roll back those changes.

-----


The Session's own permission control owns the sandbox mode and approval policy every route runs under. The router translates them for Codex (`sandboxPolicy` and `approvalPolicy` restated on every `turn/start`) and for Claude Code (its permission mode, with the write tools removed outright in a read-only Session), and an approval ask always comes back to DSH. A Session whose preset names auto approval answers those asks with the plugin's own reviewer, configured under Settings → Auto approval: model, system prompt, allow list, deny list, and review budget. Edits stay local to the settings draft until the explicit Save action succeeds; Restore all defaults also changes only that draft. That reviewer decides on the ask, the arguments a gate hands over, the recent conversation, and this Session's earlier verdicts, and its decision renders inside the card that was held back — pending first, then the verdict with risk, model, and reason above that call's output — rather than as a row beside it.
<a id="understand-the-implementation"></a>
## Understand the Implementation

<details>
<summary>Implementation details</summary>

### Federated Session ownership

The DSH Session is the shared durable transcript and client synchronization source. Codex and Claude Code keep separate native Session identities because their contexts, settings, tools, and resume behavior remain product-owned. The workspace and Git state are the file authority. Two sidecar documents connect these owners without changing the released DSH Session JSONL format.

```text
DSH root Session
├── DSH turns and standard Session events
├── Codex native thread binding
├── Claude Code native session binding
└── ZCode native session binding
```

### Turn routing

The router joins `agent/pre-step` after downstream listeners accept or rewrite input. A DSH route returns that decision unchanged. An external route writes the handoff, runs one native turn, projects ordered provider events, persists the returned native binding, and returns an empty enter decision so the DSH model does not execute the same request again. The normal agent loop still owns `turn/start` and `turn/end`.

### Product adapters

Codex starts the pinned package wrapper as `app-server --stdio` for each routed turn, then creates or resumes a persistent thread. Its mapper handles assistant, reasoning, plan, command, file, MCP, dynamic-tool, Web-search, image, and collaboration items. The app-server handshake advertises its experimental API because native plan turns send `collaborationMode` in `turn/start`. Native approvals and structured questions use the DSH interaction bridge; unsupported host-supplied dynamic tools fail closed. A later user message reaches the live turn through `turn/steer`, and an interrupt settles that turn locally after a grace period so stopping never waits on a silent app server. When another Codex client already owns the thread, the provider asks that client to run the turn over the desktop IPC router instead, because one thread admits only one app-server writer.

Claude Code uses the official Agent SDK with `persistSession: true`, resumes the retained native session id, and routes every SDK-spawned CLI process through DSH subprocess ownership. Its mapper handles assistant text, thinking, tool use, tool results, terminal results, usage, permission denials, and selected status messages. `canUseTool` and MCP elicitation use DSH approval and question services. Its prompt is a streaming input, so a later user message joins the running query and the input closes once the product reports its result.

ZCode drives the `app-server --stdio` process the installed desktop app itself runs: one long-lived process serves every session, so each turn creates or resumes a native session, subscribes to its events, and sends the prompt with the selected `modelSelection`. The turn is projected live from the product's own notifications — assistant text and reasoning stream while they are written on the same per-message live attempts the DSH loop uses, tool arguments stream while the model writes them, and tool lifecycle events publish the same DSH tool cards the product shows (Bash, file edits, reads, and web tools present through the native DSH cards); a turn whose event stream never delivered replays the persisted session timeline instead. Subagent activity is relayed into the parent session's event stream twice — a namespaced id carrying the full lifecycle, then a bare re-report that never settles — and calls are matched on their native id tail, so the re-report cannot open a call nothing answers; a call whose result the live delivery dropped outright (observed for long Agent calls) settles at turn end from the state the persisted timeline holds for it. The model catalog comes from the endpoint registry the app caches: the plan the family picker selected contributes its rows, other plans stay off the list even when the account can use them, and personal providers configured inside ZCode join with qualified ids. ZCode keeps its own skills, plugins, hooks, and MCP configuration, and its shared sign-in credentials. A workspace-write Session runs the product's `edit` mode, where routine workspace work asks nothing and the asks that remain — high-risk operations the product still flags — round-trip through DSH's approval chain; a read-only Session keeps the product's ask mode so every write is a DSH decision, and only an explicit full-access Session reaches the product's loosest mode. An ask the user has not answered is re-sent on a backoff timer (one second, doubling to ten); every re-sent frame folds into the one answer, so one question is presented and one approval recorded.

### Projection and process lifetime

The projector emits standard model-history and tool lifecycle events. Native ids become `codex:<native-id>` or `claude:<native-id>` tool-call ids, and each `tool/result` references its exact `tool/call`. One Step publishes exactly one assistant message: narration a product reports as its own item merges with the tool calls that follow it in that Step, which is the shape DSH's own loop produces and what its chat surface keeps. Assistant messages contain compact DSH stream records and provider replay metadata. A `tool/call` row repeats the name and argument text of the `tool-call` block that advertised it verbatim — the Session format pairs the two and refuses to load a log where they differ — so a product that reports one call twice is rendered once, by the DSH tool mapping, and the row carries that single rendering. Teardown closes the product protocol, requests managed termination, waits for the process range to exit, and drains the provider handle.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Architecture decision](.agents/notes/implemented/architecture/2026-09-10-federated-harness-runtime.md) — ownership, event projection, alternatives, and extension path.
- [Mid-turn steering decision](.agents/notes/implemented/architecture/2026-09-11-federated-harness-steering.md) — the per-turn steering seam and its inbox fallback.
- [Shared-thread decision](.agents/notes/implemented/architecture/2026-09-11-federated-harness-shared-thread.md) — writing to a thread another Codex client already owns.
- [Defaults and approval-settings decision](.agents/notes/implemented/architecture/2026-09-14-federated-harness-defaults-and-approval.md) — unified new-conversation defaults and explicit approval-settings persistence.
- [Stream-recovery decision](.agents/notes/implemented/architecture/2026-09-14-federated-harness-stream-recovery.md) — why a quiet Codex stream is read from its own turn record, how a lost one reconnects, and what stopping DSH does to bound conversations.
- [Message-edit removal decision](.agents/notes/implemented/architecture/2026-09-15-federated-harness-drop-message-edit.md) — why the plugin stopped editing messages and what the retained DSH-owned edit seam still does.
- [ZCode adapter decision](.agents/notes/implemented/architecture/2026-09-17-federated-harness-zcode.md) — the app-server contract, its live event projection, and the permission mapping.
- [ZCode live projection decision](.agents/notes/implemented/architecture/2026-09-18-federated-harness-zcode-live-events.md) — driving every turn from `session/event` notifications, the edit-mode permission mapping, and the DSH tool-card presentation.
- [Live attempt lifecycle decision](.agents/notes/implemented/architecture/2026-09-18-federated-harness-live-attempt-lifecycle.md) — one live attempt per streamed message, the reasoning and tool-argument channels, and why the client fold forces that pairing.
- [ZCode official-models decision](.agents/notes/implemented/architecture/2026-09-18-federated-harness-zcode-official-models.md) — the account-push investigation and why plan rows were first withdrawn.
- [ZCode plan-bridge decision](.agents/notes/implemented/architecture/2026-09-19-federated-harness-zcode-plan-bridge.md) — how authenticated plans return as personal-provider rows, and the gateway-plan boundary.
- [Source entry](src/index.ts) — configuration schema and provider composition.
- [Runtime router](src/runtime.ts) — Session selection, handoff, interactions, and pre-step interception.
- [Projector](src/projector.ts) — standard DSH assistant and tool event generation.

-----

<a id="model-experience"></a>
## Model Experience

### External Harness request

#### What the model sees

Codex, Claude Code, or ZCode receives a short continuation prompt that points to the `dsh.handoff.v2.json` envelope and its transcript export. The product reads the bounded brief or notes and complete current input from that document, then continues inside its retained native Session and the current workspace. The selected mode also uses a native product option where supported.

#### Token effect

The external product pays for its native context plus handoff content. The DSH model does not receive a duplicate request for that routed turn.

#### KV Cache effect

Native cache reuse remains product-owned because the Bundle resumes the product Session instead of rebuilding it as a third-party API conversation.

### DSH continuation after an external turn

#### What the model sees

After the user selects DSH again, the next DSH request derives history from the same root Session and includes projected external assistant messages and tool results. Provider-only status frames do not become model context.

#### Token effect

Projected user, assistant, and tool-result messages add to later DSH input like ordinary Session history. Native hidden state and unprojected protocol messages do not enter the DSH request.

#### KV Cache effect

The external turn appends history after the earlier DSH prefix. Reuse depends on the selected DSH provider and its normal handling of appended messages.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

These limits describe the current managed-provider implementation.

- **DSH-originated turns only** — the Bundle synchronizes turns started from DSH and does not tail or import turns created independently in native clients.
- **No Codex Desktop owner** — Codex uses the managed CLI app-server; Desktop computer use requires a future `attached-native-host` provider.
- **Text and reasoning stream on per-message live attempts** — each streamed message is its own live attempt that commits to its own assistant row, the same pairing the client fold expects of a native DSH request. A product that reports reasoning only when it settles (Codex summaries) still shows reasoning at settlement.
- **An open call holds the facts behind it** — the projection keeps every call adjacent to its own result, so narration, a further call, or a steered message that a product reports while an earlier call still owes a result reaches the transcript only after that call settles. Live text deltas still stream while it waits.
- **Image paths are not durable attachments** — Codex image items retain saved paths and metadata but are not admitted into the DSH attachment store.
- **Mapped tool cards** — native tools map onto DSH's own `bash`, `read`, `edit`, `write`, `grep`, `glob`, `web_search`, and `web_fetch` cards, and Codex file changes render as the diff card; product-only tools fall back to a generic card.
- **Same-turn input needs a live native turn** — steering reaches the active turn only while the product still accepts same-turn input, so a message that arrives as that turn settles becomes its own turn.
- **Shared-thread turns ride their owner** — when another Codex client owns the thread, that client runs the turn and DSH follows the turn record the app-server still serves, so those turns arrive at item granularity and their approvals and native dialogs stay in that client.
- **Card decorations follow the shipped DOM** — the approval verdict inside a tool card and the auto-approval glyph on the preset chip are drawn into the rows DSH rendered, keyed on the published `data-chat-call-id`, `data-state`, `bodyWrap`, and preset-label anchors. A release that renames them loses the decoration and nothing else; routing, reviews, and gating keep working.
- **A DSH-owned edit cannot truncate a native session's first turn** — when the turn DSH rewrites started that native session, Claude has no earlier chain entry to fork at and resumes the full session, so that session keeps the turn DSH dropped.
- **No side-effect rollback** — cancellation or failure does not restore files or external systems changed by native tools.
- **No native transcript repair** — the cursor records observed traffic but does not rescan native logs after Host process loss.
- **Pinned compatibility baseline** — upgrades from Codex 0.153.4 or Claude Agent SDK 0.3.263 require protocol and process-lifecycle verification.
- **ZCode tool arguments stream while the model writes them** — the product streams each call's arguments as `tool_input` fragments, and they publish as live tool-call chunks in the same frame group as the message's text; the settled tool card replaces them when the call schedules.
- **ZCode steering is off** — the protocol refuses a second prompt for a session whose turn is still running, so a mid-turn message returns to the inbox and runs as its own turn.
- **ZCode compatibility follows the installed app** — the provider drives the bundled agent core of the installed ZCode version; an app update that changes the protocol notifications, permission requests, or session database needs adapter verification, with `zcode.binary` pinning one copy against drift.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

This section is non-authoritative working context. Compatible extensions include native-client transcript synchronization, an attached Codex Desktop host, token-delta publication with settlement reconciliation, and durable admission of generated images.

</details>
