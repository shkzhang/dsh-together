---
description: "Install a DSH Session router that continues work through native Codex or Claude Code sessions while DSH remains the shared transcript and client display center."
kind: "package-bundle"
---

# DSH Together: Usage and technical reference

English | [中文](README.zh.md)

![DSH Together icon](../assets/together-color.svg)

The [color mark](../assets/together-color.svg) identifies the plugin. The settings sidebar uses the [monochrome mark](../assets/together-mono.svg), which inherits the current theme color.

## Summary

Install `dsh-together` when one DeepSeek Harness Session must switch between DSH, Codex, Claude Code, and ZCode without reducing every product to a third-party model API. The `/harness` command selects the Harness and `default` or `plan` mode for the next turn. Codex, Claude Code, and ZCode retain native sessions, settings, tools, MCP integrations, approvals, and questions, while their assistant and tool activity becomes standard DSH Session events. Connected DSH clients therefore share one durable chat timeline and interaction UI.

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
dsh plugin --profile web add /absolute/path/to/dsh-together
dsh --profile web --dump-config
dsh --profile web
```

Remove it with `dsh plugin --profile web remove dsh-together`. The package pins `@openai/codex@0.153.4` and `@anthropic-ai/claude-agent-sdk`; the official packages select their matching native platform payloads. ZCode has no standalone CLI distribution: the provider drives the `zcode.cjs` agent core bundled inside the installed ZCode desktop app, so routing ZCode turns requires that app installed and signed in, and the provider probes standard install paths on macOS and Windows. On Windows it also checks registered uninstall entries for custom install paths. Set `GLM_BINARY_PATH` or `zcode.binary` to override discovery.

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

The composer model picker previews another Harness when you click its icon and switches only when you select a model. The model list scrolls inside the picker when long. Models with advertised reasoning choices have an inline slider; a preset level encoded in a model ID is shown without a slider. Hovering over a dot highlights it and shows its level without changing the selection. Clicking a model selects it, or you can confirm a slider value to select the model and effort together. External selections use `/harness` and preserve the current plan mode. The composer’s plan control owns mode changes. Closing the picker or pressing Escape discards the uncommitted preview.

In **Settings → General**, the quota switch applies to every Harness. Choose circular sectors (default) or progress bars from centered visual previews. Compact labels and graphics share one footer line. Hover or focus to see each window as a card with its remaining percentage, reset date or time, and progress bar. Hover over a reset date for the exact time when reported. The picker can place Harnesses above the model list, balancing wrapped rows by window width, or beside it in a scrollable rail. In the side-by-side layout, the picker widens on larger windows and keeps a fixed height that shrinks to fit short windows. Both columns scroll independently above the footer. Harness names stay on one line; model names can wrap, with the reasoning slider below. It opens centered above the trigger when space allows and stays inside the viewport. Hover or focus an answer’s model badge for its recorded Harness, model and reasoning effort; an unrecorded effort is not inferred from the current selection.

Hovering a model row, or focusing it with the keyboard, shows an information card at once and never changes the selection. The card opens beside the picker when the window is wide enough, otherwise above it. It stays for about 0.2 seconds after the pointer leaves the row so the pointer can move into it, and rows crossed on the way to the card do not replace it. In **Settings → General**, toggle **Show model information cards** or pick one of the three previews: columns (default), bars or list. A short window shows a compact summary. The card follows the DSH locale (Chinese and English) and shows the model’s catalog description, relative capability and relative cost. Relative capability switches among the Overall, Coding, Agent and Text leaderboards and defaults to the first of them, in that order, on which the model has a result. Click a tab, or press ← / → on a focused model row, to switch; the choice is remembered. Both charts draw only the models the picker offers across all Harnesses, but ranks count every comparable model in the snapshot. Charts first include the hovered model’s neighbors in the active Harness’s model list, then the best supported model (capability) or the cheapest and most expensive supported models (cost), then supported models nearest in rank. The number of bars follows the card width, and an ellipsis marks omitted supported models. Relative cost sets the cheapest priced model of the active Harness to 1× and always shows it.

The plugin ships a public model snapshot and reads a newer cached snapshot when available. On opening the picker with information cards enabled, the Host checks the project’s versioned GitHub release asset in the background at most once every seven days by default. Hovering never makes a network request. The check sends no model, conversation or account details. Set `modelInsightsRefreshHours: false` in the Host profile for offline-only use. Models without comparable results or publisher prices are not ranked for that measure. Capability ranks use each model’s best published score on one benchmark, not the selected reasoning effort; Coding uses the Arena WebDev leaderboard. See [data sources and cost methodology](model-insight-data-sources.md).

In **Settings → General → Engine configuration**, drag a grip beside a Harness card or a model row, or focus the grip and press ↑ or ↓. Both picker layouts follow each Harness’s model catalog until you save a custom order. New models follow the saved rows in catalog order. ACP uses its model picker order, with legacy-only models appended. DSH shows provider names when several providers offer models, including rows that share a model name or ID. Reordering does not change the current selection or default model.

When switching to another external Harness without an explicit model, the router selects that provider's `defaultModel`, or its first configured model when no default is set. `@native` clears the current external override.

Reopened conversations use their saved route. If no route is saved, the selector replays explicit Harness choices or, if none were recorded, uses the latest answer’s Harness. The remembered global choice only seeds conversations without route evidence.

External model rows come from the product interface: Codex models are read from `model/list` on its app server, Claude models from the Agent SDK `supportedModels()` call, and ZCode models from the endpoint registry the desktop app caches — models of personal providers configured inside ZCode are offered with a qualified id (`sub2api/glm-5.3`), and a plan bridge re-exposes each authenticated official plan as a selectable row (`bigmodel-coding-plan/GLM-5.3-Flash`) with its own endpoint and key read live from the product state, so switching plans happens in the DSH selector without opening ZCode. The selector and app-server use the matching account provider’s model list from the same built-in registry, preferring the installed version’s cache over its bundled seed; older registries without that list fall back to the legacy plan config. Gateway plans whose endpoints reject static keys (the trial plan) stay desktop-only. ZCode resolves reasoning levels from the built-in registry in rule order; a request-mapping override without a level list preserves the inherited levels. When a row has reasoning levels, `/harness <harness> <mode> <model> <effort>` sets one explicitly. ZCode sends the chosen row to the turn as the protocol's `modelSelection`, personal provider rows included. When the ZCode registry is readable but lists no configured models, the selector offers the ZCode account model instead of reporting a failed refresh. Sign in or configure a model in ZCode and refresh to see eligible model rows.

Antigravity lists each Orchestrator variant returned by the CLI. The picker offers reasoning controls only for advertised levels; when the CLI exposes no levels for a variant, it uses the native default.

A Session hands off to a product only when the route changed or that product has no native session yet, and only when the Session already holds conversation worth carrying: the first message of a brand-new Session is forwarded like any other. Later turns are forwarded as the user's own message, so the product keeps its own conversation instead of re-reading a handoff document every time. Images attached in the composer travel with the turn: Codex receives inline image input, and Claude Code receives base64 image blocks. Every collected image is also saved as a file under the Session's handoff directory (`attachments/<content-hash>-<name>`), and the prompt names the absolute paths — a harness whose work produces documents gets both the inline image to look at and a file to copy into the workspace, instead of hunting the disks for the original.

The native-session binding is persisted the moment the product owns its session — right after thread creation or resume, long before the turn settles — so a turn that ends in a product error or an abort still leaves the resume handle behind. The message after a failed external turn continues the same native session instead of triggering a handoff to a fresh one.

A Session DSH seeded as a fork carries its parent's transcript but no sidecar, so it starts without a native binding. It can continue the parent's native thread only when its inherited prefix contains both the last projected native item and the binding's recorded event position. Earlier cuts and bindings without a recorded position use a handoff. Failed and canceled turns also record their final projected position, so editing steering cannot retain a native thread that already received the removed instruction.

Codex and Claude Code accept interjections inside their running prompt. ACP Harnesses (Antigravity, Copilot, OpenCode, Cursor, and Grok) request cancellation, wait for the prompt to end, then submit the interjection in the same native session and DSH turn. Together records the interjection in the transcript after submitting it. If an ACP prompt does not stop before the deadline, Together ends the run with an error and leaves the unsent interjection in the DSH inbox.

`/harness` or `/harness status` reports the active selection, enabled providers, native session bindings, handoff path, and advertised capabilities. Plan mode is one state across every Harness: a plan selection — for DSH or an external product — drives the built-in DSH plan UI (composer placeholder, plan chip), each external product receives its own native plan behavior per turn (ZCode's resumed sessions get the mode restated through `session/setMode`, so leaving plan never keeps running plan), and a native `/plan` or plan review moves the seat and routing back the same way. Leaving plan also follows the product's own exit: a successful native plan-exit call (Claude Code's `ExitPlanMode`, ZCode's `exit_plan_mode`) logs the official `plan/mode` inactive event, and every seat — composer UI, sidecar routing, the next turn — follows it without teaching the model any DSH-side tool. Codex drives plan through the collaboration mode the runtime restates and has no native exit signal, so a Codex plan turn offers the bridged `dsh_tool_exit_plan_mode` (no settings switch needed) and the turn prompt names it: its model submits the plan through DSH's own review flow, and the approval leaves plan mode the same way. DSH plan turns additionally require the Profile's plan-mode plugin.

Under **Agent Engine → Permissions and approvals → Lists**, use **Choose tools** beside the allow-list label. Selected tools appear as removable tags inside the field, above handwritten rules. Search registered DSH tools by full or partial ID, display name, or description. Adding a tool approves requests for that exact DSH ID in either trigger mode, even when model review is off. Rules do not override a sandbox denial, tool access control, or a session policy that forbids approval. Removing it revokes this rule. Deny rules still take priority. Selection does not share the tool or approve an external Harness tool with the same name. Handwritten rules keep their substring matching behavior. For Codex requests without a structured tool name, exact reader rules require matching bridge catalog metadata and the standard Codex approval question. Unrecognized or sensitive requests still go to review. New or legacy settings without an exact tool list default to reading notes, handoff context, and skills. A saved list, including an empty one, replaces these defaults. These rules also cover the corresponding reads on the injected DSH bridge when the adapter identifies the tool and server; unqualified product tool names do not qualify.

The approval and shared-tool pickers list tools registered globally or by an available Agent preset, including `web_search` and `web_fetch` when enabled. A shared tool is offered to an external Harness only if the current Agent can use it; sharing does not waive approval.

### Automatic approval failures

When no reviewer model is configured, automatic approval uses DeepSeek-V4.1-Flash if DSH advertises it, or the first registered text model otherwise. An explicitly saved reviewer is retained. Reviews on the official DeepSeek route request non-thinking mode independently of the conversation's effort setting. Choose **Select review model automatically** in the provider menu to switch back.

The permission settings panel saves the reviewer’s `onError` policy explicitly: `ask` requests human approval (the default), `deny` rejects and returns the service diagnostic to the Harness, and `allow` grants the action. This policy handles service errors, timeouts, missing reviewer services, and unusable responses; a valid model denial stays denied. Cancellation always withdraws the action. Review records retain the original diagnostic, and concurrent requests keep their own reasons. Denials entering through the approval waterfall inject the reason into the owning agent’s next-step input; external Harness routes use their existing same-turn input forwarding.

### Configure the Bundle row

The Bundle inserts row `dsh-together`. A later Profile patch can replace that row and supply deployment settings:

```yaml
- id: dsh-together
  name: dsh-together
  config:
    newConversation:
      harness: dsh
      mode: default
    handoffRoot: .dsh/handoffs
    maxHistoryMessages: 200
    handoff:
      mode: auto
      summaryBudgetTokens: 8192
    modelProbeWarmup: false
    modelInsightsRefreshHours: 168
    codex:
      enabled: true
      launchMode: system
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

Codex uses the executable installed on the DSH Host by default. If the desktop app or service does not inherit your terminal’s PATH, set `codex.binaryPath` to the absolute executable path. Windows system mode requires `codex.exe`, not an npm `.cmd` or `.bat` shim. Set `codex.launchMode: bundled` explicitly to use the pinned compatibility distribution; a missing system CLI never selects it automatically.

When Codex App Server omits a failed command or its result, the plugin reads the current turn’s local rollout tail. It fills an existing tool card in place; for a missing card, it uses the next matching native item to recover the original position. If that position is no longer available, the plugin marks the card as recovered and puts it before the final answer. An unavailable rollout leaves the transcript unchanged. Recovery does not run the command again or request approval.

| Field | Default | Meaning |
| --- | --- | --- |
| `newConversation.harness` | `dsh` | Initial Session route: `dsh`, `codex`, `claude`, or `zcode` |
| `newConversation.mode` | `default` | Initial collaboration mode: `default` or `plan` |
| `defaultHarness` | — | Accepted alias for `newConversation.harness` |
| `defaultMode` | — | Accepted alias for `newConversation.mode` |
| `handoffRoot` | `.dsh/handoffs` | Absolute or workspace-relative owner of handoff and state files |
| `maxHistoryMessages` | `200` | Maximum prior DSH model-history messages copied into one handoff |
| `modelProbeTtlMs` | — | Legacy key accepted for profile compatibility; catalogs no longer expire |
| `modelProbeWarmup` | `false` | Probe enabled non-ACP catalogs during plugin load; ACP probes on demand |
| `modelInsightsRefreshHours` | `168` | Hours between public model snapshot update attempts (24–720); `false` uses only bundled and cached data |
| `team.maxDepth` | `3` | Maximum configured-member delegation depth; the root is depth zero |
| `team.catalogPageSize` | `16` | Maximum role summaries per catalog page |
| `team.outputPageChars` | `16000` | Maximum characters per member-output page |
| `handoff.mode` | `auto` | Handoff strategy: `auto`, `summary`, `notes`, or `minimal` |
| `handoff.summaryBudgetTokens` | `8192` | Token budget one handoff brief may occupy |
| `handoff.summaryTurnTimeoutMs` | `120000` | How long the source-side summarization turn may run |
| `handoff.notesFreshnessMs` | `1800000` | Age at which notes stop carrying an `auto` handoff alone |
| `handoff.transcriptTailKiB` | `256` | Tail cap of the exported plain-text transcript |
| `handoff.envelopeCapKiB` | `256` | Whole-envelope cap; brief and notes are trimmed to fit |
| `handoff.injectUnifiedSkill` | `false` | Materialize the handoff-protocol skill into each harness's skills directory |
| `handoff.injectNotesSkill` | `true` | Materialize the notes skill (dsh_notes_* usage) into each harness's skills directory |
| `codex.enabled` | `true` | Register Codex when the subprocess service is available |
| `codex.launchMode` | `system` | Use the installed Host CLI, or choose `bundled` for the pinned compatibility distribution |
| `codex.binaryPath` | Host `PATH` | Absolute CLI path in system mode; takes precedence over PATH discovery |
| `codex.versionProbeTimeoutMs` | `5000` | Deadline in milliseconds for `codex --version`, used for runtime checks and system-mode app-server startup |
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
| `claude.modelOverrides` | unset | Native Claude model ID → actual gateway model ID. Scoped to the plugin's Claude SDK process |
| `zcode.enabled` | `true` | Register ZCode when its agent core is found on this machine |
| `zcode.models` | `[]` | Fallback model rows for the Web Harness selector when the endpoint registry is unreadable; ZCode picks its model at the account level |
| `zcode.env` | `{}` | Explicit environment overlay after DSH credential scrubbing |
| `zcode.binary` | probed | Absolute path of the bundled `zcode.cjs` when the installed app is elsewhere |
| `zcode.home` | `~/.zcode` | Root of the ZCode installation (or `ZCODE_HOME`), where the session database and cached endpoint registry live |
| `zcode.dbPath` | `~/.zcode/cli/db/db.sqlite` | ZCode session database, when the installation keeps it elsewhere |
| `*.disposeGraceMs` | `3000` | Grace between managed process termination tiers |
| `<ACP provider>.steerCancelTimeoutMs` | `10000` | Deadline in milliseconds for the current ACP prompt to finish after an interjection requests cancellation |

Use `newConversation` as the unified default object. When both forms provide a value, the corresponding `newConversation` field takes precedence.

An external default must have its provider enabled. The Profile must provide `ctx.subprocess` before an external provider becomes selectable. Native authentication, product homes, settings, project instructions, Skills, hooks, and user-configured MCP servers remain product-owned. The router does not automatically attach the remote-workspace MCP server or expose a remote-tool mode setting; explicit provider MCP launch support remains available.

### Collaboration settings

When **Remember the last selection** is on, choosing a Harness and model sets the default for new conversations immediately, without sending a message. Continuing an older conversation does not change that default. DSH’s native model picker saves the DSH model through the host’s model settings.

Settings → Agent Engine groups General, Team members, Prompts, Handoff and tools, and Permissions and approvals in keyboard-accessible tabs. Tab labels stay on one line; the strip scrolls horizontally when needed. Changes save automatically: switches and selections write immediately; text writes on blur or after a pause. The header reports saving, saved, or unsynced changes with a retry. Incomplete team member templates stay as marked local drafts until they are valid.

At the top of General under **Engine configuration**, each Harness has its own expandable card. Open it to see available runtime details and model controls. The model list shows one display name and one switch per row.

At startup, the plugin checks registered Harnesses for a local executable or bundled SDK. Detected Harnesses are available for new selections by default. Detection does not launch the Harness or check sign-in. Saved switches take precedence, and the settings page cannot override a disabled Host profile. **Check and refresh** in the runtime row repeats local detection even when the runtime was missing at startup. If a runtime is found, the action also refreshes the conversation selector’s model catalog. It reports the runtime source and version when available, not sign-in or readiness to run a turn. A failed catalog refresh retains the selected model; defaults affect new conversations without replacing existing selections.

In the local Host UI, expand an engine in **Agent Engine → General** and save its **Runtime path**. Codex in system mode and the ACP adapters accept absolute paths to local executables (`.exe` on Windows except for the Cursor CLI launchers described below); ZCode accepts its `zcode.cjs` core. The field is absent for bundled runtimes and for engines disabled or pinned by the Host Profile. Clear the field and save to restore automatic discovery. Restart DSH after saving or clearing a path; **Check and refresh** still checks the running Host’s current configuration.

The shared English DSH environment prompt is enabled when no preference is stored. It preserves native identity and instructions, explains handoff and two-scope notes, respects equivalent-tool and approval rules, and requests clickable file links and the available `present` delivery tool for standalone files. Existing explicit opt-outs, empty text, and custom instructions stay unchanged. The Prompts tab switches between the shared editor and each Harness's own with an in-page tab strip, keeping drafts across switches, and configures each Harness independently: shared text precedes the selected Harness's text, and disabling either does not disable the other. Changes apply on the next turn without interrupting current work. DSH receives a system-prompt section; managed Codex and Claude use their native append channels.

Copilot loads a `*.instructions.md` file without an `applyTo` filter via `COPILOT_CUSTOM_INSTRUCTIONS_DIRS`, OpenCode uses an unused `OPENCODE_CONFIG_CONTENT` or `OPENCODE_CONFIG` override with `instructions`, Cursor loads a local rules plugin via `--plugin-dir`, and Antigravity registers an extra directory containing `AGENTS.md` via `agy acp --add-dir`. DSH writes a separate instruction snapshot before starting each turn process, including resumed sessions, and removes it after process exit. Model discovery does not create these files. Existing workspace and home rules stay untouched; the native agent decides how it combines the sources. Without a separate rule source, ACP uses session-level `systemPrompt` in `append` mode when advertised, otherwise it uses turn-context text. Grok's `--rules` is not verified for ACP turns; ZCode's app-server does not expose a session-local append field. Neither adapter edits project or home rules. Codex IPC handoffs do not send the configured append fragments.

If a Claude-compatible gateway only accepts `user` and `assistant` in `messages`, configure `claude.modelOverrides` to map a pre-Opus-4.8 Claude capability profile to the gateway's actual model ID (for example, `claude-opus-4-7` → `deepseek-v4.1-flash`). The SDK keeps its top-level system prompt and configured append; no global Claude settings are changed. The picker displays the resolved gateway model ID for mapped entries without changing how the SDK selects the model.

Enable **Instruction debugging** at the bottom of **AI engines → General**. Expand **Full outgoing message** under the turn’s opening user message to see the complete text submitted by DSH to the external Harness, including your message and context sent in the same payload. **Context injection** shows instructions separately by delivery method: native append, reused append, rule file, or turn context. For attachments, the record shows the name when available, MIME type, and byte count; it does not duplicate the file. These local diagnostics do not capture the provider’s final system prompt, its existing session history, or tool results. They stay outside the session log and handoff exports. Debugging is off by default; turning it off stops new records without hiding earlier ones.

A Codex app-server that stops answering mid-turn is recovered instead of waited on. DSH reads the thread record the app-server still serves, publishes the facts the Session never received, and settles the turn when that record already ended; when the reads themselves fail, a fresh app-server resumes the thread and follows the record to its end. Disposing the plugin interrupts and terminates every turn it still drives, so quitting DSH stops the bound conversation. A resumed thread publishes what happened while DSH was away before the next turn adds to it, which keeps the Codex transcript and the DSH Session the same story.

### Configured team members

Only when the user explicitly asks to manage saved team member templates may the root lead use `get_team_member_template` or `manage_team_member_template`. Add, edit, or delete one exact id; edit and delete require the revision from the detail tool. Writes require DSH approval and do not start, change, or stop existing agents. A stale settings page must be reopened before saving.

Team members lists reusable roles as collapsed cards: each header shows the Harness mark, the role name, and the model it runs on, and opening it reveals a name, Harness, explicit model, description for the lead, requirements for the member, and optional reasoning effort. A new or incomplete role opens on creation and marks itself until it can be stored. DSH roles use the official model catalog, including provider-specific reasoning levels; Codex and Claude use their native catalogs. Model and effort selects retain saved values and the last usable catalog when discovery fails. Switching providers clears the model and effort; switching models clears unsupported efforts. Additions, removals, and the recursion switch are written as they happen, and a change that cannot be stored keeps the typed value in place with the header's retry. Saved changes affect new instances, not existing members.

Set **Maximum parallel instances** in each role card. The default is 1 per template per team. Launches count instances that are starting, queued, or running; reaching the limit rejects a new launch before it creates a session. Changing the limit does not stop existing instances or restrict follow-up messages to them.

`list_team_members({})` returns paged role summaries without the requirements. `spawn_team_member({ member, task })` creates an official continuable child and returns its instance `id`, `name`, `target`, and configured `harness`/`model`. The `member` reference accepts an exact id (preferred) or a unique exact display name; ambiguous names fail with candidate ids before creating a child. Use `get_team_member_output({ id, cursor, limit })` for bounded output and the last durable turn outcome; only the direct parent can read it. With Agent Teams loaded, lead-created instances join its roster and use official `send_message`, `list_agents`, `wait_agent`, task tools, and completion notifications. Send messages to the returned `target`; completed instances can cold-resume. Without Agent Teams, children use the official subagent lifecycle and its available controls. Use `interrupt_team_member({ id })` to interrupt a directly owned running member without deleting its session or queued messages. It is automatically shared even after deleting the template. Official tools are retained. A nonempty role catalog automatically bridges member tools and available official controls to native Harnesses as `dsh_tool_<name>`. Team tool definitions expose plain JSON Schema to the DSH tool registry; Zod metadata stays out of the shared tool catalog.

For a blind review, call `spawn_team_member({ member, task, contextMode: "task-only" })` with a native DSH role. Inline the anonymized material, rubric, and expected result in `task`; do not rely on file paths, attachments, or session references. The member has no tools or approval access. It receives a fixed minimal instruction, the task text, explicit text from the user or direct parent, and its own isolated replies. Parent history, workspace instructions, shared notes, memory, and configured prompts are excluded from the model request. The policy is recorded per instance and remains in force on cold continuation. Codex, Claude, and ZCode launches are rejected before creation in this mode. Omit `contextMode` for ordinary delegation.

A member card’s Permission mode applies to new launches only. Read only and Workspace write use their named sandbox without approval requests; Full access removes the sandbox and requires confirmation in settings. Automatic approval uses the workspace sandbox and the existing automatic approval preset. Existing templates without a mode retain the official delegation policy; new cards start in Read only. Only user settings can change the selection.

Members cannot delegate by default. Enabling the setting permits DSH-controlled delegation within `team.maxDepth`; native Codex and Claude delegation stays disabled so it cannot bypass that policy. Ordinary official subagent tools outside configured members retain their own policy. Members share the filesystem; working requirements do not change permissions. The feature requires the activation and model-selection APIs in official DSH 0.2.2; ZCode member launches are rejected because per-member model and delegation controls are unavailable. The member prompt distinguishes the execution Harness from DSH orchestration; use the recorded request and binding, not model self-description, to verify execution. The read-only `skill` loader stays outside the plugin's blanket effectful-tool review, while downstream denials and the child's approval policy remain in effect. Native member tool activity is retained as assistant replay metadata, not separate live tool cards. See the [member lifecycle decision](../.agents/notes/implemented/architecture/2026-11-18-configured-harness-members.md).

### Handoff between Harnesses

Switching the Harness mid-conversation writes a bounded `dsh.handoff.v2` envelope (schema `dsh.handoff.v2.json`) plus a tail-capped `transcript.md` export into the Session's handoff directory. Four strategies, drawn as cards on the settings page (Agent Engine → Handoff and tools), pick what the envelope carries and switch live, and the Profile `handoff.mode` field is the deployment default:

- `summary` — before the switch, the previous harness receives one short English summarize prompt on its own bound session (never a copy of the context) and its answer becomes the handoff brief. For an external target, the summarization turn projects into DSH as one streaming `federated_handoff` tool card; a native DSH target records the brief through a compaction checkpoint instead.
- `notes` — the envelope carries the cross-harness notes the harnesses maintain through the `dsh_notes_write` MCP tool (capped at 64 KiB, maintained as compact checkpoints); a fresh notes file carries the handoff on its own.
- `minimal` — pointer plus the newest input only; the target pages the exported transcript through the `dsh_context_read` MCP tool (or its own file tools) and picks its own context.
- `auto` — fresh notes, otherwise the previous harness's summary.

The managed `dsh-federated-notes` skill owns checkpoint scope and curation. The lead records progress, evidence paths and pending work in session notes; project notes contain only verified reusable constraints and decisions, not task diaries, transient errors or deployment hashes. Teammates report to the lead instead of concurrently rewriting project notes. Reads page at 16 KiB and expose `nextOffset`, full `fileBytes`, and `compactRecommended` once only one read page remains below the 64 KiB cap. Filtering changes page `bytes`, not `fileBytes`; read all unfiltered pages before replacing a file. Writes count the stored trailing newline and never automatically discard content. Concurrent full replacements still require a single curator; there is no compare-and-swap guarantee.

`dsh-team-members` covers role discovery, explicit delegation authorization, disjoint assignments, follow-up, result verification and note ownership. These workflow skills are registered in DSH's skill catalog and materialized into enabled native Harness skill homes under the managed-marker policy. The existing notes/handoff switches remain effective; foreign skill files and custom prompt text are preserved. Short prompt cues point to skills instead of repeating their full procedures.

Every handoff also carries `projectNotes`: a bounded 4 KiB excerpt of the workspace's project-level notes with the full file path, `bytes`, and `truncated`. One workspace's project notes are shared by every conversation in it, so a target harness starts from the workspace's durable decisions instead of reading the file first; the prompt names the path for the content beyond the excerpt, and a notes edit changes the memo key, so the next handoff quotes the newer text.

Every strategy shares one stable floor: when the source summary fails — the previous harness is unavailable, quota-exhausted, or slower than `summaryTurnTimeoutMs` — the envelope falls back to a deterministic digest built from DSH's own session log (recent user requests plus the newest assistant answer), records `fellBackFrom` and the reason, and the target turn proceeds. Carrier sizes are bounded by the `handoff.*` fields: fixed file names per session, one brief capped by the token budget, one capped notes file, one tail-capped transcript.

On a switch back to DSH, history within `summaryBudgetTokens` remains unchanged and needs no summary call. Larger histories use the live handoff mode, prompt, budget, timeout, and fallback before downstream pressure checks or the first native request, even without an earlier request header. The official compaction transaction replaces model-visible history while preserving the original log, the system head, and current input. The checkpoint includes the transcript path and prioritizes unanswered user corrections; its body is token-metered to the configured budget, with official checkpoint framing added separately. Cancellation or a rejected checkpoint stops native admission instead of sending the oversized original history. See the [native handoff decision](../.agents/notes/implemented/bug-fix/2026-11-13-federated-native-handoff.md).

For external targets, every carrying mode injects the federated MCP server (`dsh_federated`) and a short unified prompt: Codex receives the rules as `developerInstructions` on `thread/start`/`thread/resume`, Claude Code as a preset `append`, and ZCode through its native imported history while the MCP server attaches per session with session isolation. A managed skill (`dsh-federated-handoff`) is materialized into each harness's own skills directory under a managed-marker policy — a foreign file at the same path is never overwritten, and nothing is ever written into the workspace. Native DSH checkpoints name exported files for its own file tools; they do not inject an external MCP server.

### DSH tool sharing

In DSH, the conversation rows and automatic-tool chips use localized names and function icons. Hover over a name for the wire ID. A small link on a supported tool row means an external Harness called it through the DSH bridge; a native call has no link. Independent MCP clients choose whether to display the advertised Chinese titles.

When `render_ui` is shared, new calls use the native GenUI card. When `artifact` is shared, new calls are recorded as native `artifact` calls with the artifact metadata, so the reply's `dsh-ui` marker renders the interface. The tool result stores the card data for replay without executing the tool again; existing logs are not rewritten.

The Handoff and tools tab lists automatic tools without editable switches. When DSH offers `present` to the current agent, `dsh_tool_present` is automatically available even with optional sharing off. It uses DSH's existing delivery, permissions, and approval pipeline; ordinary code edits need no delivery card. Other registered tools remain opt-in. Remote-workspace tools are not automatically added, and the optional catalog excludes `present` to avoid a misleading second switch.

Settings → Agent Engine → Handoff and tools exposes DSH-side abilities to the external harnesses as MCP tools. A set of owned tools rides every external turn by default, listed as automatically provided: `dsh_open_file` opens a workspace file in the DSH right sidebar (the tool call posts to the DSH web host, the Session's client polls it in, and the sidebar reveals the preview); `dsh_goal_update` lets the harness report goal status — `complete` ends automatic continuation with the objective met, `blocked` reports one condition persisting across rounds, `pause` requests a pause — and runs through DSH's own `update_goal` registry tool inside the calling turn's driver, so the same authority rules a native model call runs under (open turn plus direct human input or the exact goal round) apply unchanged, and the goal service rejects `resume` from the model so only a human re-arms a stopped goal; `dsh_skill_read` returns any DSH skill's full body by name — the skill catalog a federated leg carries names skills with one description line, and this tool opens the component vocabularies and protocols behind those names; and the background-job trio lets the harness run long work in the DSH workspace without holding its turn open — `dsh_job_run` starts a command through the registry `bash` tool's background form and answers with the job id at once, `dsh_job_output` reads a job's output (optionally waiting), `dsh_job_kill` cancels one — with tool-jobs delivering the completion notice to the owning agent in-session, which wakes an idle agent and reaches the harness as its next external turn. The settings document's `materializedSkills` list names DSH skills copied into every enabled harness's own skills directory each external turn (managed-marker policy: a foreign file at the path is never touched), so a harness reads them as native skills instead of hunting for files the catalog only names. The remaining DSH tool catalog groups by its providing MCP server (`mcp__<server>__<tool>` public names): one switch shares a whole server's tools, while tools outside that namespace toggle per tool, and the search field is followed by bulk select and clear actions that switch every tool the current search shows (a server group counts as its whole set); an enabled entry is injected as `dsh_tool_<名称>` and executes through DSH's native pipeline (approvals and sandbox included). The injected handoff tools (`dsh_context_read`, `dsh_notes_*`) are listed in the auto-inject card as well — they follow the selected handoff mode and only switch with it, never by hand. `dsh_notes_read` pages a notes file by byte `offset`/`limit` (16 KiB pages) and filters whole `## ` entries with `query`, so a harness with a large notes file reads one page or one topic instead of the whole file; the native DSH tools implement the same two parameters with the same metadata head.

Skill reads and materialization use the current agent scope, workspace, and cancellation signal, matching the advertised DSH catalog. Unavailable or non-model-invocable skills are not bypassed; discovery errors remain visible instead of appearing as an empty catalog.

### What DSH clients receive

For an external turn, the router appends the accepted user message, synthetic DSH step boundaries, provider-complete assistant messages, tool calls, and tool results directly to the root DSH Session. Each append uses normal Session publication, so existing Web and mobile clients receive standard Chat and tool cards. Supported approval and question callbacks use the existing DSH interaction services.

Expand a Computer use (`mcp__cua_repl__js`) call to view its screenshots alongside text. Historical calls can show previews when their saved result contains the complete raster image; an unavailable image shows a notice instead of Base64.

When a search citation arrives without a usable source link, the desktop chat displays “source link unavailable” in the answer, including in historical replies. Existing links and the stored transcript are unchanged. See the [citation display decision](../.agents/notes/implemented/bug-fix/2026-11-20-unresolved-search-citations.md).

Claude Code's `Monitor` startup remains a tool call; its background progress, task membership, completion and cancellation arrive as native context notices. Polls inside one Monitor command are not separate tool calls. A native result settles the displayed answer without waiting for the background connection to exit, including when its text duplicates an assistant message.

Claude subagent permission requests use the same DSH approval and question services, but do not open tool calls in the parent transcript. Their calls and results stay in the subagent sidechain; the parent `Agent` call settles on its own result. See the [subagent permission ownership decision](../.agents/notes/implemented/bug-fix/2026-11-15-federated-claude-subagent-permissions.md).

The DSH subagent tree shows read-only child records for Claude `Agent`/`Task` calls and Codex orchestrator subagents. Claude background children stay running after the parent tool returns its launch receipt. The Claude connection follows the child transcript within a bounded window and closes the record on the native outcome or connection loss. This activity does not enter the parent conversation. Codex uses its rollout transcript. The external Harness still runs the child; background task controls stay separate. See [Claude background subagent projection](../.agents/notes/implemented/bug-fix/2026-11-21-claude-background-subagent-projection.md).

### The running indicator names the active Harness

DSH's running row has one indicator: a whale tail whose animation is a 60-frame APNG used as a CSS mask. It carries no slot and no product identity, so it keeps showing DSH's whale while Claude Code, Codex, or ZCode works the turn. Inside its existing decoration layer in `conversation.input.left`, the plugin finds that whale — by the running indicator's class name and by the whale's own path data, which covers both the running row and a tool row that draws the same whale itself — hides the shipped geometry instead of removing it (DSH re-renders that subtree, and removing it would fight that reconciliation), and draws the active Harness's own running mark in the same 14px box. A whale a tool row draws itself is redrawn inside that same SVG instead: a new sibling would inherit the row's flex gap and push its text along.

External Harnesses reuse the same product logos as the selector. **Settings → General** previews bounce, spin, and breathe (the default). Spin pauses upright, completes one quick revolution, then rests upright. Every external logo stays still when reduced motion is enabled.

Routing back to DSH restores the whale untouched, since it is DSH's own mark. When the decoration layer cannot find the whale — a renamed class or path upstream — the mark simply does not appear and the running row stays as shipped.

### Files and recovery

`dsh_context_read` reads an atomic, tail-capped `context-transcript.md` snapshot prepared before each external provider turn, including the accepted user input. It is available before the first handoff and refreshes on continuation turns. The separate `transcript.md` remains the handoff snapshot described by the envelope hash; the MCP page reports which file it read. Codex MCP cards display content text or the protocol error message, retain native result metadata, and keep failed calls red. Historical federated MCP cards unwrap stored JSON envelopes for display without rewriting session logs.

An external-born Session records its protected system head inside the first opened step, before the first user message. The projector uses its actual step number and never adds another head to an existing transcript. Verify persistence compatibility after an official-runtime upgrade with `node --expose-internals scripts/check-session-replay.mjs /path/to/official/dsh`; for a Desktop ASAR runtime, use its Electron executable with `ELECTRON_RUN_AS_NODE=1`. The check uses fake providers and reloads serialized histories in separate processes without model requests.

The sidebar notes panel reads the same files in two scopes: session notes (this conversation) and project notes (the workspace). A project read resolves the workspace from the live Session's header first — exact for native and federated conversations alike — then from the workspace record that resolution persists beside the session, then from the handoff envelope, and finally from the workspace directory that holds a project notes file; the answer reports the resolved `cwd` and the `source` it came from, and a project write is refused when no workspace is resolved rather than landing in an unnamed directory. The panel lists each `## ` entry as one row that can be searched, expanded, edited and added; deleting takes a second confirming click. Stamped entries show local time (files record UTC). Text before the first `## ` appears as an overview entry and is kept unchanged when other entries are edited. If a model or another window changed the notes before a save, the panel refuses to overwrite them, reloads, and keeps the editor text. The panel follows the DSH language.

The default paths are `.dsh/handoffs/<session-id>/dsh.handoff.v2.json`, `transcript.md`, `notes.md`, and `state.v1.json`. The envelope carries the strategy record, the bounded brief or notes, transcript facts with a content hash, complete current input, routing metadata, native bindings, and capability metadata; the fixed file set keeps the directory constant-size across any number of handoffs. The state file retains the selected Harness, mode, and one native binding per product. Writes are atomic and owner-only on POSIX systems.

If a provider fails after a native tool starts, the projector writes an error result for every unfinished tool and closes the synthetic step before propagating the failure. A completed external user turn without visible assistant text is rejected; a background continuation carrying only task notices may finish without another answer. The workspace and Git state remain authoritative because native tools can change files before cancellation or failure; this Bundle does not roll back those changes.

### Session references and history

On managed external routes, DSH records the user's original `@session` and `@file` tokens for the chat bubble and edit/resend. The external model sees `@sessionId` with a `dsh_session_query` hint and file paths with on-demand read guidance. No referenced transcript or file contents are attached just because the message cites them. Native DSH still records the lightweight `@sessionId` rewrite as part of the user message. Set `lightweightSessionReferences: false` in the plugin's Cordis `config` to keep the host's original session-reference behavior; disabling it does not add native snapshots to external routes.

`dsh_session_query` is always offered on managed routes and registered as a native DSH tool. It uses the host's session-query service, not an exported handoff snapshot. `action: search` takes `query` and returns matching session ids, titles when available, and text excerpts. Use `role: user` to match only direct human messages, or `role: assistant` for assistant text. `action: read` takes `sessionId` and reads newest first; use `throughSeq` with a search hit's `seq` to start there. Copy `nextCursor` into `cursor` with the same action and filters, omitting `throughSeq` on continuation. A long message may span pages; `seq` and `offset` identify its fragments.

Keyword search is limited to the active session's exact working directory. An exact `sessionId` can read any session the current DSH instance can load, regardless of its working directory. The tool excludes injected user-role context, non-text blocks, and tool events. Search uses the host index and verifies hits against stored messages. A page may contain fewer hits than requested if it filtered candidates; use `nextCursor` if present. Read replies are capped at 12 KiB of JSON, and search replies contain at most eight short excerpts. Publishing the tool does not change approval policy.

-----


<a id="review-approvals"></a>

In **Agent Engine → Permissions and approvals**, **Native requests only** handles native permission requests without adding review to routine DSH commands and edits already governed by the host. **Proactive review** additionally reviews otherwise allowed native tools with side effects when the profile enables `reviewNativeTools`. Both modes require DSH approval for unclassified plug-in tools, whether called by DSH or shared with an external Harness. Sharing exposes a tool; it does not grant approval. Tool-prefix and restricted-network checks still apply. New installations start in native mode; existing settings without a trigger keep proactive review.

Claude Code approval records retain the `dangerouslyDisableSandbox` flag when the native Bash call supplies it. The SDK sends requests directly to its configured Messages endpoint; the plugin reports SDK API rejections without rewriting roles or retrying through a different endpoint.

The active Harness keeps its own sandbox and decides which permissions to request. On calls that require approval, DSH checks deny rules before allow rules. For unclassified DSH tools, only an exact tool selection grants approval without review; text rules cannot grant it. If neither matches, a session on the auto-approval preset uses the configured reviewer model. Choose **Ask the user only** in the reviewer provider list to skip model review without clearing the saved reviewer or changing either rule list. Other presets send unmatched requests to the user. Settings save as you edit them. The review verdict appears on the tool card when that call is visible in the transcript.

On Host startup, the Together bundle adds **自动审批** (Auto Approval) (`auto-approve`) to the permission menu if that ID is missing. The added preset uses `sandbox: workspace-write` and `approval: ask`. It does not change the default selection or write to the Profile. Select the preset in the chat menu to use it. If a custom Profile has no existing preset with this pair of policies, Together does not add one automatically: a legacy session with that pair could otherwise start using model review without a new selection.

If the Profile or another bundle already defines `auto-approve`, Together keeps the existing name and policy. It can review requests for that preset when it uses `approval: ask` and model review is enabled. With `approval: never`, Together does not run model review for that preset. A similarly named preset with a different ID is kept but not routed by its label; include its actual ID in the Together entry’s `config.autoApprovePresets` to route it. If another approval handler settles the request before Together, it is not reviewed again.

In **Agent Engine → Permissions & Approval**, set **Max review attempts (including first)** to 1–5. The default is 2: one initial request and one internal retry. Each attempt has its own timeout. Only service failures, including an unusable response or a timeout, are retried. A valid decision, cancellation, or a rule match does not trigger a retry. After the attempts run out, DSH applies the configured failure policy. An unclassified DSH tool cannot run on a reviewer error: an allow-on-error setting sends that request to the user instead, and a missing answerer prevents execution. When the policy denies the request, the diagnostic tells the Harness to retry the same approval request once and ask the user for explicit approval if that retry also fails.

The local approval audit (`federated-harness/auto-approve-audit.jsonl` under the DSH home) records the review route, model, and failed attempts in order, including failures before a successful retry. A stream failure retains the code, HTTP status, and request ID when the adapter supplies them. An absent HTTP status does not show whether a request was sent: an error inside a response stream can also lack that status. An unusable verdict records the finish kind and whether final text, reasoning only, or neither was present, without recording those response contents.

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

The router joins `agent/pre-step` before downstream listeners. When returning to DSH, it first bounds oversized external history, then delegates input admission and preserves the downstream decision. An accepted external route writes the handoff, runs one native turn, projects ordered provider events, persists the returned native binding, and returns a reject decision so the DSH model does not execute the same request again. The normal agent loop still owns `turn/start` and `turn/end`; native handoffs create no synthetic model step.

### Product adapters

Codex starts the resolved Host CLI (or the pinned wrapper in explicit `bundled` mode) as a stdio `app-server` for each routed turn, then creates or resumes a persistent thread. Its mapper handles assistant, reasoning, plan, command, file, MCP, dynamic-tool, Web-search, image, and collaboration items. Model discovery, turns, and reconnects use the federation plugin’s legacy `initialize.clientInfo` name `codex-tui` and the selected Codex version: `--version` output in system mode and the package version in bundled mode. A system version probe must succeed before startup. Codex generates the app-server request headers; the plugin does not set a User-Agent or add an originator environment override. The app-server handshake advertises its experimental API because native plan turns send `collaborationMode` in `turn/start`. Native approvals and structured questions use the DSH interaction bridge; unsupported host-supplied dynamic tools fail closed. A later user message reaches the live turn through `turn/steer`, and an interrupt settles that turn locally after a grace period so stopping never waits on a silent app server. When another Codex client already owns the thread, the provider asks that client to run the turn over the desktop IPC router instead, because one thread admits only one app-server writer.

Claude task lifecycle frames update the matching `claude` job in DSH: the roster shows its label, latest progress and terminal reason, and stopping the job asks the CLI to stop the task. Progress and status frames do not open turns or add context-injection rows. Claude's model-visible task results and permissions follow their normal paths. A composition without a job controller does not list these tasks. Handoff exports exclude legacy Claude telemetry without changing saved sessions.

Closing a managed Codex connection settles its pending local turn as interrupted without waiting for the interrupt grace timer; an already received native terminal keeps its result. Provider disposal waits for child exit and does not reconnect deliberately closed work. The runtime closes unfinished tool cards with an interruption error. This does not retroactively release turns already stuck in a running Host.

Claude Code uses the official Agent SDK with `persistSession: true`, resumes the retained native session id, and routes every SDK-spawned CLI process through DSH subprocess ownership. Each DSH session retains one serial SDK connection and open prompt/control channel across foreground results. Background output buffers until an inbox wake attaches a new DSH turn's projector, approvals and cancellation signal; that wake does not resend input the native model already received. `canUseTool` and MCP elicitation acquire the currently attached turn instead of retaining the previous turn's callbacks. `AskUserQuestion` uses DSH questions and returns the native `answers` encoding. Ordinary prompts wait for both native idle and the preceding run's result before entering the retained connection. Route, model, permission or system-prompt changes, edits, cancellation, session disposal and plugin unload stop the affected connection and await cleanup; unfinished tools are not automatically replayed. See the [Claude connection-lifetime decision](../.agents/notes/implemented/bug-fix/2026-11-11-federated-claude-background-lifetime.md).

For `ZCODE_APP_VERSION`, the provider uses the explicit profile value, then the selected app bundle’s version, then the inherited value if the bundle does not supply a version. The ZCode core builds the request headers.

ZCode drives the `app-server --stdio` process the installed desktop app itself runs: one long-lived process serves every session, so each turn creates or resumes a native session, subscribes to its events, and sends the prompt with the selected `modelSelection`. The turn is projected live from the product's own notifications — assistant text and reasoning stream while they are written on the same per-message live attempts the DSH loop uses, tool arguments stream while the model writes them, and tool lifecycle events publish the same DSH tool cards the product shows (Bash, file edits, reads, and web tools present through the native DSH cards); a turn whose event stream never delivered replays the persisted session timeline instead. Subagent activity is relayed into the parent session's event stream twice — a namespaced id carrying the full lifecycle, then a bare re-report that never settles — and calls are matched on their native id tail, so the re-report cannot open a call nothing answers; a call whose result the live delivery dropped outright (observed for long Agent calls) settles at turn end from the state the persisted timeline holds for it. The model catalog comes from the endpoint registry the app caches: the plan the family picker selected contributes its rows, other plans stay off the list even when the account can use them, and personal providers configured inside ZCode join with qualified ids. ZCode keeps its own skills, plugins, hooks, and MCP configuration, and its shared sign-in credentials. A workspace-write Session runs the product's `edit` mode, where routine workspace work asks nothing and the asks that remain — high-risk operations the product still flags — round-trip through DSH's approval chain; a read-only Session keeps the product's ask mode so every write is a DSH decision, and only an explicit full-access Session reaches the product's loosest mode. An ask the user has not answered is re-sent on a backoff timer (one second, doubling to ten); every re-sent frame folds into the one answer, so one question is presented and one approval recorded.

**Experimental ACP adapters.** GitHub Copilot runs as `copilot --acp --stdio`, OpenCode as `opencode acp`, [Antigravity](https://antigravity.google/docs/cli/acp/) as `agy acp`, [Cursor](https://cursor.com/docs/cli/acp) as `agent acp`, and [Grok CLI](https://docs.x.ai/build/cli/headless-scripting) as `grok --no-auto-update agent stdio`. Install and authenticate in the vendor's CLI first. The plugin starts the installed binary over stdio instead of bundling or updating it. ACP identifies the local client as `dsh-together` and its plugin version; the CLI owns the HTTP client information that reaches its model service. Each turn starts a separate process. When the CLI advertises `session/load` or `session/resume`, the plugin reuses the native session ID. It reports unsupported resume instead of silently creating a replacement.

At startup, DSH Together offers ACP adapters whose native executables resolve. Explicit choices in **Agent Engine → General** take precedence. The Host profile can lock any switch off by setting the corresponding adapter's `enabled: false`. Each accepts `binaryPath` (absolute; when omitted, the Host searches `PATH`), `model` (optional native model ID), `models` (profile catalog, default `[]`), `env` (process environment overrides), `startupTimeoutMs` (default `15000`), and `disposeGraceMs` (default `3000`). On Windows, the lookup checks the current system and user PATH if the inherited PATH has no matching runtime. An explicit `binaryPath` or Profile `env.PATH` override takes precedence. Use a native Windows CLI, not a WSL-only path. Windows Cursor also accepts the official `agent.cmd` and `cursor-agent.cmd` launchers in PATH or as a manually configured path. Together runs Cursor’s adjacent bundled `node.exe` and `index.js`, including versioned installs, without executing a shell script. Other Windows CLI adapters require a native `.exe`.

Expand a Harness in **General** to inspect its executable, check the CLI version, and manage default and selectable models. ACP model discovery runs on demand, even before the first conversation. It starts the installed CLI, opens a session in a temporary directory without sharing tools or sending a prompt, and caches the models the CLI advertises. **Detect and refresh** queries the CLI again. If ACP reports that authentication is required, sign in or configure credentials in the official CLI and recheck. A successful version check does not establish authentication. The list may contain only **Auto** or one model, depending on the CLI. If the CLI advertises no models, the picker uses the configured list or default model ID; if neither is set, use **Native default**.

Changes to Harness and model switches take effect in the plugin's picker after the settings save, without reloading the Host. They do not cancel a turn or replace a model already selected in a Session. DSH itself stays enabled; its individual models can be hidden in the same picker. These are selection preferences, not provider access controls.

OpenCode question forms, including first-use web search provider selection, go to the DSH question UI; unsupported forms and credential requests are not shown. Copilot uses an authenticated turn-local HTTP connection to the same DSH MCP servers used by stdio clients. The connection closes at turn end. MCP calls must be in the shared tools list and still use the existing DSH approval checks.

ACP shows an effort control when the selected model exposes a reasoning option. Antigravity’s matching legacy model variants can also supply advertised catalog levels; explicit changes are checked against the CLI’s current options before sending the prompt. When the CLI exposes only a model ID with a preset level, such as a Cursor variant, the picker shows the level without letting you edit it separately.

ACP supports ordinary sessions that can answer permission requests, including the default workspace preset and DSH automatic approval. Full access and the DSH network toggle are not required. The Harness controls the CLI’s file and network access; DSH does not sandbox the ACP process. DSH tool approval and network settings still apply to shared tools executed by DSH. Strict read-only presets, presets without approval, plan mode, edits to prior turns, and configured team members are unavailable. Images require advertised support.

When Antigravity advertises native modes, the plugin selects native Default; it does not substitute Antigravity Auto for DSH automatic approval. Other ACP products retain their native permission settings. DSH decides permission requests sent to the plugin and approves only the current call. Native operations that do not send a request do not go through DSH approval.

Each successful external model catalog is saved under the DSH data directory with no expiration timer. With no saved list, the first request waits for a probe. After restarting DSH, opening a Harness tab in the model selector displays the saved rows first and refreshes that Harness once in the background. The selector's refresh icon and **Detect and refresh** in settings also update the saved list. A failed refresh keeps the last successful list.

The model selector’s **Plan quota** section shows the windows, remaining percentages, reset times and credits reported by the native client, separately from DSH session tokens and cost. Codex and Grok reuse their model probe connections. Claude Code uses the official Agent SDK’s experimental `/usage` control method with transcript scanning disabled. Antigravity runs its built-in `/usage` command, and Copilot reads entitlement buckets through its CLI SDK server. OpenCode Go reports its 5-hour, weekly and monthly windows through an isolated OpenCode CLI server bound to loopback. The CLI must be signed in to an OpenCode Console workspace with Go allowance. This does not cover other OpenCode providers or Console spend budgets.

In **Settings → General → Engine configuration**, registered Harnesses with reported quota show it on their collapsed rows. The rows share the model selector’s quota switch and appearance.

Quota can arrive after the models. It refreshes with an actual model catalog probe, not each time a cached tab is opened. The last result of each Harness is kept in `native-quota.json` under the plugin data directory, so after a restart the picker shows it (with its query time) before the first probe finishes, and a running probe never delays the picker. A failed probe still reports quota as unavailable; a reported setup requirement, such as a missing plan, removes the stored result. Missing quota does not prevent model selection; hover over the refresh button for details when no quota is shown. The refresh icon spins while the catalog loads; repeated clicks are disabled until it finishes. The Harness rail and model list still scroll, but their scrollbars are hidden in all themes. Cursor reads the official CLI’s interactive `/usage` panel in an empty temporary workspace when the native completion is offered. The panel can show included, Auto and API use and a billing reset date without an exact time. The `cursor.quotaWarmupMs` option defaults to 5000 and only delays the background quota lookup. DSH account quota is not integrated.

ZCode first checks the enabled official personal GLM Coding Plans in the Desktop active provider settings. It prefers a plan selected in ZCode; if both plans are eligible with no plan selected, it uses ZCode’s configured family, then BigModel. Selecting a third-party model does not change the quota source. If no eligible active plan is available, the lookup falls back to an unambiguous personal BigModel or Z.AI API Key in the provider settings. The plugin sends only the selected plan key to its vendor’s fixed, read-only endpoint, without copying login tokens, impersonating ZCode, or forwarding third-party keys. This does not read Start or team plan balances. Set `zcode.codingPlanQuota: false` to disable lookup, or specify a dedicated Host environment variable (`DSH_…_KEY`) as below to override discovery. Use `bigmodel` for BigModel or `zai` for Z.AI. The deadline defaults to 5000 milliseconds.

```yaml
zcode:
  codingPlanQuota:
    platform: bigmodel
    apiKeyEnv: DSH_GLM_CODING_PLAN_KEY
    timeoutMs: 5000
```

Antigravity's legacy aliases for reasoning levels are folded into the base model's slider; existing selections still work. Cursor uses its per-model ACP reasoning options when advertised; the slider never offers a level not listed by Cursor.

ACP sends handoff context and user text as ordered prompt blocks; shared instructions use the rules, append, or turn-context route described above. Before sending a handoff, the plugin saves any new native binding and writes an `unconfirmed` receipt under `delivery/`. A valid `session/prompt` response acknowledges it. A missing acknowledgment does not mean the product missed the prompt. The same DSH attempt is not automatically resent; a later user turn can make a new attempt. Other adapters use their existing delivery paths. Offline protocol replay does not establish full turn compatibility with a signed-in CLI or across Host platforms.

### Projection and process lifetime

When GenUI’s optional completion wait is enabled, the federated adapter awaits its completion callback after projecting the external answer and before closing the DSH turn.

The projector emits standard model-history and tool lifecycle events. Native ids become `codex:<native-id>` or `claude:<native-id>` tool-call ids, and each `tool/result` references its exact `tool/call`. One Step publishes exactly one assistant message: narration a product reports as its own item merges with the tool calls that follow it in that Step, which is the shape DSH's own loop produces and what its chat surface keeps. Assistant messages contain compact DSH stream records and provider replay metadata. A `tool/call` row repeats the name and argument text of the `tool-call` block that advertised it verbatim — the Session format pairs the two and refuses to load a log where they differ — so a product that reports one call twice is rendered once, by the DSH tool mapping, and the row carries that single rendering. Teardown closes the product protocol, requests managed termination, waits for the process range to exit, and drains the provider handle.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Architecture decision](../.agents/notes/implemented/architecture/2026-09-10-federated-harness-runtime.md) — ownership, event projection, alternatives, and extension path.
- [Mid-turn steering decision](../.agents/notes/implemented/architecture/2026-09-11-federated-harness-steering.md) — the per-turn steering seam and its inbox fallback.
- [Shared-thread decision](../.agents/notes/implemented/architecture/2026-09-11-federated-harness-shared-thread.md) — writing to a thread another Codex client already owns.
- [Defaults and approval-settings decision](../.agents/notes/implemented/architecture/2026-09-14-federated-harness-defaults-and-approval.md) — unified new-conversation defaults and explicit approval-settings persistence.
- [Stream-recovery decision](../.agents/notes/implemented/architecture/2026-09-14-federated-harness-stream-recovery.md) — why a quiet Codex stream is read from its own turn record, how a lost one reconnects, and what stopping DSH does to bound conversations.
- [Message-edit removal decision](../.agents/notes/implemented/architecture/2026-09-15-federated-harness-drop-message-edit.md) — why the plugin stopped editing messages and what the retained DSH-owned edit seam still does.
- [ZCode adapter decision](../.agents/notes/implemented/architecture/2026-09-17-federated-harness-zcode.md) — the app-server contract, its live event projection, and the permission mapping.
- [ZCode live projection decision](../.agents/notes/implemented/architecture/2026-09-18-federated-harness-zcode-live-events.md) — driving every turn from `session/event` notifications, the edit-mode permission mapping, and the DSH tool-card presentation.
- [Live attempt lifecycle decision](../.agents/notes/implemented/architecture/2026-09-18-federated-harness-live-attempt-lifecycle.md) — one live attempt per streamed message, the reasoning and tool-argument channels, and why the client fold forces that pairing.
- [ZCode official-models decision](../.agents/notes/implemented/architecture/2026-09-18-federated-harness-zcode-official-models.md) — the account-push investigation and why plan rows were first withdrawn.
- [ZCode plan-bridge decision](../.agents/notes/implemented/architecture/2026-09-19-federated-harness-zcode-plan-bridge.md) — how authenticated plans return as personal-provider rows, and the gateway-plan boundary.
- [Source entry](../src/index.ts) — configuration schema and provider composition.
- [Runtime router](../src/runtime.ts) — Session selection, handoff, interactions, and pre-step interception.
- [Projector](../src/projector.ts) — standard DSH assistant and tool event generation.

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

After the user selects DSH again, the next DSH request derives history from the same root Session. Short histories retain projected external messages; oversized histories become the configured handoff checkpoint followed by the current input. The complete original events remain in the log, and the checkpoint names a bounded transcript export for further reading. Transient provider status frames do not become model context.

#### Token effect

Short projected histories add to DSH input like ordinary Session history. A native handoff replaces oversized history with a budgeted checkpoint body plus official framing; current system context, tools, and input remain the native loop's responsibility. Native hidden state and unprojected protocol messages do not enter the DSH request.

#### KV Cache effect

A short external turn appends history after the earlier DSH prefix. A handoff checkpoint changes that prefix, so earlier cache reuse is not guaranteed. Reuse remains provider-owned.

### Configured members

#### What the model sees

The lead receives role summaries and instance identities, not every role's requirements. In ordinary mode, each child receives its captured requirements, delegation policy, and task. Native members receive the current user inputs and shared-tool manifest; their execution metadata is retained with the ordinary assistant record. DSH members use the configured DSH provider directly. For Claude Code and Codex members, the native Harness receives the saved reasoning effort; the DSH bridge does not validate it as a DSH model setting.

#### Token effect

Each member pays for its own context. Reading output adds only the requested page to the parent's input; native member execution does not trigger an additional DSH model request.

#### KV Cache effect

Native bindings resume per child; model cache behavior remains provider-owned. Changing a role template affects only later launches and does not rewrite existing child context.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

These limits describe the current managed-provider implementation.

- **DSH-originated turns only** — the Bundle synchronizes turns started from DSH and does not tail or import turns created independently in native clients.
- **No Codex Desktop owner** — Codex uses the managed CLI app-server; Desktop computer use requires a future `attached-native-host` provider.
- **Text and reasoning stream on per-message live attempts** — each streamed message is its own live attempt that commits to its own assistant row, the same pairing the client fold expects of a native DSH request. A product that reports reasoning only when it settles (Codex summaries) still shows reasoning at settlement.
- **An open call holds the facts behind it** — the projection keeps every call adjacent to its own result, so narration, a further call, or a steered message that a product reports while an earlier call still owes a result reaches the transcript only after that call settles. Live text deltas still stream while it waits.
- **Image paths are not durable attachments** — Codex image items retain saved paths and metadata but are not admitted into the DSH attachment store.
- **Mapped tool cards** — native tools map onto DSH's own `bash`, `read`, `edit`, `write`, `grep`, `glob`, `web_search`, and `web_fetch` cards, and Codex file changes render as the diff card. ACP Harnesses (Antigravity, Cursor, OpenCode, GitHub Copilot, Grok) map by the call's ACP kind, file locations, diff and input fields, so a read file opens from its card; a call whose input arrives in a later update is shown once the input is known. MCP calls and product-only tools fall back to a generic card.
- **Same-turn input needs a live native turn** — steering reaches the active turn only while the product still accepts same-turn input, so a message that arrives as that turn settles becomes its own turn.
- **Shared-thread turns ride their owner** — when another Codex client owns the thread, that client runs the turn and DSH follows the turn record the app-server still serves, so those turns arrive at item granularity and their approvals and native dialogs stay in that client.
- **Card decorations follow the shipped DOM** — the approval verdict inside a tool card and the auto-approval glyph on the preset chip are drawn into the rows DSH rendered, keyed on the published `data-chat-call-id`, `data-state`, `bodyWrap`, and preset-label anchors. A release that renames them loses the decoration and nothing else; routing, reviews, and gating keep working.
- **A DSH-owned edit cannot truncate a native session's first turn** — when the turn DSH rewrites started that native session, Claude has no earlier chain entry to fork at and resumes the full session, so that session keeps the turn DSH dropped.
- **No side-effect rollback** — cancellation or failure does not restore files or external systems changed by native tools.
- **No native transcript repair** — the cursor records observed traffic but does not rescan native logs after Host process loss.
- **Pinned compatibility baseline** — upgrades from Codex 0.153.4 or Claude Agent SDK 0.3.319 require protocol and process-lifecycle verification.
- **ZCode tool arguments stream while the model writes them** — the product streams each call's arguments as `tool_input` fragments, and they publish as live tool-call chunks in the same frame group as the message's text; the settled tool card replaces them when the call schedules.
- **ZCode steering is off** — the protocol refuses a second prompt for a session whose turn is still running, so a mid-turn message returns to the inbox and runs as its own turn.
- **ZCode compatibility follows the installed app** — the provider drives the bundled agent core of the installed ZCode version; an app update that changes the protocol notifications, permission requests, or session database needs adapter verification, with `zcode.binary` pinning one copy against drift.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

This section is non-authoritative working context. Compatible extensions include native-client transcript synchronization, an attached Codex Desktop host, token-delta publication with settlement reconciliation, and durable admission of generated images.

</details>
