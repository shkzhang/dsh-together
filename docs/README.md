---
description: "Orchestrate DSH, Codex, Claude Code, ZCode, and six ACP coding agents inside one DeepSeek Harness session with shared tools, context handoff, unified approvals, and cross-harness teamwork."
kind: "package-bundle"
---

# DSH Together: Full Usage & Technical Reference

English | [中文](README.zh.md)

<p>
  <img src="../assets/together-color.svg" width="56" height="56" alt="DSH Together icon" />
</p>

**DSH Together** (npm package: `dsh-harness-together`) is a multi-agent session router plugin for DeepSeek Harness. It unites **DSH, Codex, Claude Code, ZCode, GitHub Copilot, OpenCode, Antigravity, Cursor, Grok CLI, and Kimi Code** inside a single durable DSH conversation timeline — driving each product's official runtime rather than flattening them into generic model APIs. Native subscriptions, session resumption, Hooks, Skills, and MCP servers remain intact while gaining smart cross-engine handoff, shared notes, DSH tool bridging, AI auto approval, and cross-harness team orchestration.

---

## Table of Contents

1. [Installation & Upgrading](#install)
2. [Per-Harness Setup Matrix (CLI / ACP / SDK / Desktop App)](#harness-setup)
3. [Switching Engines, Model Information Cards & Plan Quotas](#switching-and-picker)
4. [Context Handoff, Shared Notes & Session References](#handoff-and-notes)
5. [DSH Tool Sharing, Unified Permissions & AI Auto Approval](#tools-and-approvals)
6. [Cross-Harness Teamwork & Native Subagent Projection](#team-and-subagents)
7. [Cordis Profile Configuration Reference](#configuration)
8. [Storage Layout, Diagnostics & Troubleshooting](#troubleshooting)

---

<a id="install"></a>
<a id="use-this-bundle"></a>
## 1. Installation & Upgrading

Choose **Check for updates** beside **Settings → Agent Engine**. For registry installs, Together asks the DSH plugin manager for npm versions first. A definitive answer skips GitHub. Unsupported installs or failed checks fall back to GitHub Releases. Checking does not install or restart anything. Without GitHub, release notes, issue links and fallback checks may be unavailable; model insights can still use bundled or cached snapshots.

If an update fails, check which step failed and whether the old version is available. When pnpm reports only a conflict count during removal, Together tries an offline check in a temporary directory using the Desktop runtime and local cache. If it cannot identify the exact versions, the window shows the log without an exemption button. Review the listed packages before allowing them. Together rechecks offline findings before adding only the confirmed versions to the active profile’s `minimumReleaseAgeExclude` and retrying.

The minimum full-support baseline is DSH `0.2.2-rc.5` with Cordis `4.1.0`. Tools remains optional: without the service or `tools.resolve()`, ordinary external turns and non-registry bridge tools remain available, but registry sharing (including goal/job proxies) is disabled. An available but broken admission API fails the turn; it never falls back to unrestricted execution. The published Tools `0.2.0-rc.2` package is tested for this limited fallback, not as a supported complete older host.

### 1.1 Install in Desktop (recommended)

Open **DeepSeek Harness Desktop → Plugins → Add plugin**, enter `dsh-harness-together`, and enable it. If prompted to reload or restart Desktop, reopen the app to activate client UI extensions.

### 1.2 Install via DSH CLI

```sh
dsh plugin add dsh-harness-together
dsh plugin --profile web add dsh-harness-together
dsh plugin remove dsh-harness-together
```

### 1.3 Local archive (dependencies may still require network access)

Download `dsh-harness-together-<version>.tgz` from [GitHub Releases](https://github.com/shkzhang/dsh-together/releases) and run:

```sh
dsh plugin add ./dsh-harness-together-0.1.1.tgz
```

> **Migrating from legacy `dsh-federated-harness`**: If an earlier internal build named `dsh-federated-harness` is installed, run `dsh plugin remove dsh-federated-harness` first so commands and settings panels are not registered twice. Existing state under `~/.dsh/federated-harness` and workspace `.dsh/handoffs` sidecars remain 100% compatible with zero manual migration.

---

<a id="harness-setup"></a>
## 2. Per-Harness Setup Matrix (CLI / ACP / SDK / Desktop App)

Loading the plugin does not pre-spawn external agent processes in the background; runtimes start on demand only when probing a catalog or executing a turn routed to that harness.

### 2.1 Runtime & Prerequisite Matrix

| Agent | Harness ID | Protocol / Driver | What to Install Locally | Default Launch / Discovery | Auth & Native Config Source |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **DeepSeek Harness** | `dsh` | Host built-in loop | Nothing extra | Built into DSH Host | DSH model providers & Profile settings |
| **Codex** | `codex` | App Server (`stdio` / IPC) | Official `codex` CLI (automatic setup available) | `codex app-server` | `~/.codex` login, MCP & config |
| **Claude Code** | `claude` | Official Agent SDK (bundled) | Claude Code login or gateway settings | SDK bundle, system CLI, managed CLI or custom path | `~/.claude` auth, Hooks, Skills & MCP |
| **ZCode** | `zcode` | Desktop App Server (`stdio`) | **ZCode Desktop App** (no standalone CLI) | Auto-discovers bundled `zcode.cjs` | `~/.zcode` login, personal providers & plans |
| **GitHub Copilot** | `copilot` | ACP (`stdio`) | GitHub Copilot official CLI | `copilot --acp --stdio` | Copilot CLI sign-in & config |
| **OpenCode** | `opencode` | ACP (`stdio`) | OpenCode official CLI | `opencode acp` | OpenCode CLI providers & credentials |
| **Antigravity** | `antigravity` | ACP (`stdio`) | Google Antigravity official CLI | `agy acp` | Antigravity CLI sign-in |
| **Cursor** | `cursor` | ACP (`stdio`) | Cursor official CLI | `agent acp` (or `cursor-agent`) | Cursor CLI account sign-in |
| **Grok CLI** | `grok` | ACP (`stdio`) | xAI Grok official CLI | `grok --no-auto-update agent stdio` | Grok CLI account or API key |
| **[Kimi Code](#kimi-code)** | `kimi` | ACP (`stdio`) | Official Kimi Code CLI | `kimi acp` | Run `/login` in the CLI or configure a model |

> **One-click provider & MCP setup tip**: If you have not configured model providers, MCP servers, or Skills across Claude Code, Codex, OpenCode, and DeepSeek Harness yet, you can use the open-source desktop configurator **[CC-Switch](https://github.com/farion1231/cc-switch)** to manage them visually instead of hand-editing JSON / TOML / YAML files.

### 2.2 Per-Engine Setup & Platform Details

Select an engine card in local **Settings → Agent Engine → General → Setup guide → Quick setup**. Choose **Detect and refresh** for an existing installation. Otherwise choose **Prepare automatically**, review the version and channel, then **Install this version**. Together downloads only after confirmation and selects a separate copy after version and protocol checks. It never changes PATH or overwrites an existing install. An unsuccessful check leaves the previous version active. If the handshake requires authentication, configure the official app or tool and choose **Recheck and activate**. Reopening the panel does not require a new download. Detection and model lists do not establish model access. CC Switch can also configure providers for Codex and Claude Code.

Windows, macOS and Linux use available x64 or ARM64 builds. Managed installation does not invoke system npm, Node.js or Git. Archives require system tar; if it is missing, use the publisher’s instructions or specify an existing path. Linux builds also depend on libc. On Windows, Cursor may need Git for Windows at runtime and Kimi Code requires its Git Bash shell. ZCode still requires its desktop app.

Codex, Claude Code, Copilot, OpenCode and Grok check official npm for release metadata first. On network or HTTP failures, Together checks npm-signed metadata from npmmirror. Mirrors can lag: review the version on first install. If a newer managed version is active, Together shows both versions and keeps the current one. If Windows finds only a `.cmd` or `.bat` launcher, select a native `.exe` or a managed copy.

After confirmation of a release from official npm, Together samples the same build from both sources and prefers the faster one. It checks SHA-512 for npm and Antigravity files and SHA-256 for Kimi Code. Where supported, it downloads parts in parallel and resumes interrupted parts within the same installation. Servers without range support and Cursor use whole-file downloads. The guide displays speed, bytes received and verification status. For slow downloads, leave the panel open. Together checks the result of the confirmed installation without starting another download.

The guide’s **Network diagnostics** checks npm, npmmirror, GitHub, Cursor, Antigravity and Kimi Code separately. The last three checks cover the publisher’s release metadata and package URL, not the npm mirror. If a publisher is unreachable, reuse a local copy or specify its path. Reachability does not verify account or model access. **Advanced settings** offers automatic, system, manual and direct modes. Manual proxy addresses must use `http://host:port` without credentials. Select **General** at the top left to return to engine ordering, toggles, paths and new chat preferences.

In automatic mode, public downloads honor the DSH proxy environment first. Otherwise Together checks the current macOS or Windows user’s fixed HTTPS proxy and domain exceptions. It does not execute PAC scripts or connect directly to SOCKS proxies. Use a manual HTTP proxy on those networks. This does not configure the engines or affect host downloads before Together is installed.

In the local engine settings, open **Runtime component → Set path manually** and enter an absolute path. After an edit, **Detect and refresh**, **Save path** and Enter all save the change and wait for the host to confirm it before checking the new path. If saving fails, Together keeps your input and does not check the old program. New connections use the new path without restarting DSH. Clear the field and save to restore automatic discovery; for Claude Code, select another source instead. If the host profile pins a path, change it in that profile.

#### DSH (`dsh`)
- Uses the host DeepSeek Harness loop, models, skills, and tools directly.
- When starting a new session or switching back to `dsh` from an external harness, DSH Together validates any persisted reasoning `effort` against the active native DSH model's advertised capabilities and automatically falls back to that model's advertised default when unsupported.

#### Codex (`codex`)
- **System mode (default)**: Check explicit paths, the active managed copy, then Host `PATH`. Without a search-path override, also check the user’s `.local/bin` and common Codex app locations. Check `codex --version` before launch.
- **Compatibility mode (`codex.launchMode: "bundled"`)**: Use the separately managed `0.153.4` release or reuse a matching legacy installation. New plugin installs do not pull in Codex automatically. Confirm the pinned version in Settings if missing.
- **Windows specifics**: System mode requires a native `codex.exe` binary (legacy `.cmd` / `.bat` npm shims are rejected to prevent shell-quoting corruption). If the GUI process inherited a stale `PATH`, the plugin automatically re-reads Machine and User `PATH` from the Windows Registry. Do not point `binaryPath` at WSL-only Linux paths.
- **Shared thread ownership**: When another desktop Codex client already owns the active thread, `codex.attachedOwner: true` (default) delegates the turn through the local IPC router; set a dedicated `codex.home` if you prefer complete isolation (requires signing in once inside that isolated home).

#### Claude Code (`claude`)
- `@anthropic-ai/claude-agent-sdk` is bundled out of the box — no external ACP flag is needed. Sign in with Claude Code or configure `~/.claude/settings.json` and it works immediately.
- **Select a CLI** in local **Settings → Agent Engine → General → Engine configuration → Claude Code → Runtime component**. Existing settings default to **Bundled with SDK**. If the platform component is missing, choose **Use managed version** and then **Prepare automatically**. **System CLI** detects a local `claude` executable. **Custom path** requires an absolute executable path (`.exe` on Windows). Choose **Detect and refresh** to check the external CLI version and model list. The panel reports SDK and CLI versions separately.
- **Install or update independently**: select **Managed by Together**, choose **Prepare automatically** or **Check official release**, and confirm. Together downloads a separate copy from npm or its signature-verified mirror and checks its SHA-512, version and SDK initialization handshake before activation. A failed check preserves the previous managed copy. This mode requires a successful first install. With `cliInstallTimeoutMs: false`, only an existing copy can be used.
- **When changes apply**: new connections use the selected CLI without restarting DSH. Active turns and pending background continuations retain their original connection. Missing files do not trigger a fallback. If an external version is incompatible, select the SDK bundle again. Switching executables does not switch accounts.
- Maintains a persistent per-session SDK connection (`persistSession: true`), supporting native `AskUserQuestion` prompts, subagents, and background monitor tasks.
- **Strict-role gateway compatibility**: For third-party Anthropic-compatible gateways that accept only strict `user` / `assistant` message roles (and reject newer Opus 4.7+ control frames), map capability profiles to concrete gateway model IDs via `claude.modelOverrides`.

#### ZCode (`zcode`)
- **Desktop App runtime (no standalone CLI)**: Install **ZCode Desktop**, then sign in or configure a personal API provider. Personal providers do not require a ZCode account.
- **Automatic discovery**: On macOS, Together checks `/Applications` and `~/Applications` first, then looks for publisher-signed ZCode bundles in the Spotlight index; on Windows, it checks standard paths and the uninstall registry. Together launches the bundled `zcode.cjs` core, not the desktop app.
- **Custom app path**: In **Settings → Agent Engine → General → Engine configuration → ZCode**, use **Choose App** on macOS Desktop or enter the full path to the `.app` or `zcode.cjs`. Once saved, new tasks use the selected core while running tasks finish on the original core. Reading the model registry does not verify that the core can start. Enter a path manually if Spotlight cannot find or verify the bundle.
- **Model changes**: Together reads the personal providers configured in ZCode and adds metadata from ZCode's built-in registry. After adding a model to an existing API provider, refresh the model picker. ZCode 4.0's running core reloads the registry without restarting DSH.
- **Models & Coding Plans**: Exposes personal provider models (`provider/model`) alongside authenticated official personal GLM Coding Plan models (trial gateway plans that reject static keys remain desktop-only).

#### Six ACP Harnesses (`copilot` / `opencode` / `antigravity` / `cursor` / `grok` / `kimi`)
- **Runtime component**: Cursor and Antigravity need their official CLI (`agent` / `agy`), not just the desktop IDE. Prepare it in Settings and complete any account setup in the publisher’s tool.
- **Detection and manual paths**: Reuse existing components. Windows and macOS also check the user’s `.local/bin`, plus `.opencode/bin` for OpenCode. When automatic preparation is available, the manual path editor starts collapsed.
- **Antigravity on Windows**: Select **Manage engines and paths → Antigravity**. Choose `agy.exe` in Desktop or enter its absolute path, not the desktop app `Antigravity.exe`. If the host profile pins the path, change `antigravity.binaryPath` there instead.
- **Engine-specific behavior**:
  - **Cursor (`agent acp`)**: On Windows, in addition to native `.exe` binaries, official `agent.cmd` and `cursor-agent.cmd` wrappers are supported directly — DSH Together resolves and launches the co-located bundled `node.exe` and `index.js` without invoking `cmd.exe`.
  - **GitHub Copilot (`copilot --acp --stdio`)**: Bridges shared DSH MCP tools over a per-turn authenticated loopback HTTP endpoint that closes immediately when the turn finishes.
  - **OpenCode (`opencode acp`)**: Native interactive question forms (including first-run web search provider selection) render directly inside DSH's question UI.
  - **Antigravity (`agy acp`)**: Selects native `Default` approval mode whenever advertised so DSH's unified permission policy and AI Auto Approval stay authoritative.
  - **Session resumption**: Native sessions resume automatically when the CLI advertises `session/load` or `session/resume`.
  - **Interrupted handoffs**: Native replies, tool activity, or a valid prompt response confirm receipt of the context before the turn finishes. After a later error or cancellation, the next message resumes that session without repeating the completed handoff. Allocating a thread or replaying history alone does not confirm receipt.

<a id="kimi-code"></a>
#### Kimi Code (`kimi acp`)

1. Select **Kimi Code** in Quick setup and choose **Detect and refresh**. Together checks `PATH` and `.kimi-code/bin` in your home directory. You can also set the absolute path to `kimi` or `kimi.exe`. Windows requires Git Bash from [Git for Windows](https://github.com/MoonshotAI/kimi-code#install). If you installed Git after starting Desktop, Together checks the saved system and user `Path` and appends a Git directory to the Kimi process only if it finds both `git.exe` and the accompanying `bin/bash.exe`. If the profile sets `kimi.env.PATH`, include Git’s `cmd` or `bin` directory there.
2. If the CLI is missing, choose **Prepare automatically**. Together downloads the x64 or ARM64 executable for macOS, Windows or Linux (glibc) from Kimi’s official distribution and checks its SHA-256 against the release manifest without running an installer script.
3. Start the detected `kimi` in a terminal and run `/login` or configure your own model. Refresh in Together, then use the composer’s model picker or `/harness kimi` to switch.

Each model shows its own thinking options before you switch. Move a slider to select both the model and a level, such as Low, High, or Max, or Off and On. Models with fixed thinking show “Always thinking” instead of a slider. Hover over a row to see the context window, input capabilities, and model ID reported by the CLI. If the CLI lacks `kimi provider list --json`, the picker has only ACP metadata, which typically includes thinking options for the current model alone.

Together hands off the conversation context when you switch to Kimi. On return, it prefers `session/resume` to continue the bound thread without replaying the transcript. DSH displays Kimi’s question forms and one-time permission requests. Choose interactive or automatic approval. Together requires Kimi’s native `Default` mode rather than using `Auto` or `YOLO` to bypass DSH review. DSH can review only the requests Kimi sends and cannot confine native tools to its file or network sandbox. Read-only, no-prompt and plan modes are not supported.

---

<a id="switching-and-picker"></a>
## 3. Switching Engines, Model Information Cards & Plan Quotas

### 3.1 Unified Composer Picker & Appearance Customization

Open the model picker at the bottom-right of the chat composer to:
- **Switch harnesses & models**: Browse all enabled engines and their cached model catalogs instantaneously while refreshing the active catalog once in the background.
- **Adjust reasoning effort**: Pick from the exact effort levels advertised by each model (`low`, `medium`, `high`, `xhigh`, `max`, etc.).
- **Customize look & layout** (**Settings → Agent Engine → General**):
  - **Engine visibility & ordering**: Enable/disable engines, drag to reorder them, or hide individual models (including specific DSH models).
  - **Picker layout**: Choose between **Harnesses on the left** (two-column view) and **Harnesses on top** (compact tabs).
  - **Working logo animations**: Display each active engine's mark in the live status pill with **Bounce**, **Spin**, **Breathe**, or static styling.

**What the assistant sees.** On a regular turn, Together tells the assistant which Harness, mode, model ID and reasoning effort it selected, including the provider for native DSH when available. A `null` model or effort leaves that choice to the engine. The selection is not confirmation of what a remote provider ultimately ran.

The read-only `list_harness_models` tool (`dt_list_harness_models` on an admitted external connection) returns the current selection and enabled Harness IDs with no arguments. Pass `harness` to list models, then add either `model` for an exact ID or `query` to search by name or ID and inspect available effort levels and context limits. For `dsh`, use `provider` to distinguish identical IDs. Pass `nextCursor` as `cursor` with the same filters for another page. External catalogs come from cache; refresh a missing catalog in Together settings.

### 3.2 `/harness` Slash Command Reference

Run `/harness` to see the current binding, mode, model and available catalogs. Switch these values from the composer, or use `@native` to let the external engine choose its own model or reasoning effort.

```text
/harness
/harness <id> [default|plan] [model=<id>|@native] [effort=<level>|@native]
/harness mode <default|plan>
/harness model <id|@native>
/harness effort <level|@native>
```

- **Supported `<id>` values**: `dsh`, `codex`, `claude`, `zcode`, `copilot`, `opencode`, `antigravity`, `cursor`, `grok`, `kimi`.
- **Mode support**: `default` works across all 10 engines; `plan` mode is supported on `dsh`, `codex`, `claude`, and `zcode` (ACP engines currently support `default` mode only). Extensions can query adapter support with `togetherHost.supportsWorkerPlan(id)`. `selectWorkerSession` rejects unsupported Plan requests before switching and never substitutes normal execution. Native DSH also requires the session’s plan-mode service.

### 3.3 Side-by-Side Model Information Cards

Hovering or keyboard-focusing any model row in the picker opens a **Model Information Card** beside the picker (or above it on narrow viewports):

- **Specs & summary**: Shows publisher, context window, max output tokens, and model-specific capability notes.
- **Four public capability leaderboards**: Switch across **Overall** (Epoch Capabilities Index), **Coding** (Arena WebDev), **Agent** (Arena Agent), and **Text** (Arena style-controlled Text) via click or `←` / `→` arrow keys to compare models available across your harnesses.
- **Relative cost within the active Harness**: Blends published catalog USD unit prices at 80% input + 20% output and normalizes against the **cheapest positively priced model in the active Harness (`1×`)**.
- **Display & refresh controls**: Toggle cards or switch between **Vertical Bars**, **Horizontal Bars**, and **Compact List** in **Settings → General**. Snapshots refresh quietly every `168` hours by default (set `modelInsightsRefreshHours: false` for offline bundled data only). See [model-insight-data-sources.md](model-insight-data-sources.md) for methodology and attributions.

### 3.4 Live Plan Quotas & Hover Breakdown

The picker and collapsed rows in **Settings → General → Engine configuration** show native subscription plan quotas separately from DSH token metering. If a CC Switch account change is still refreshing the catalog when you open the picker, the refresh icon keeps spinning.

- **Ring / Bar styles & hover popover**: Choose **Sector Rings** or **Progress Bars**; hover the quota labels or charts to see remaining percentages and exact reset dates for each time window (`5h`, `7d`, monthly) and model pool (e.g., Gemini and Claude). Blank space to the right does not open the popover.
- **Quota position**: In Appearance, choose **Picker footer** (default) or **Model info card**. Disabling the card moves the quota back to the footer. In Favorites, the quota follows the hovered or keyboard-focused model without switching the session. The horizontal scrollbar hides after about 0.9 seconds of inactivity and stays visible during keyboard focus.
- **Auto-refresh quota**: Off by default, this reuses the previous hover preference. When enabled with quota display on, checks can run after you view quota details for 2 seconds, after 5 completed main-chat requests on one engine, or at random intervals of 15–30 minutes. Automatic checks are at least 5 minutes apart per engine. Manual checks remain available.
- **Eligible accounts**: Automatic checks require existing quota data and verified OAuth. Codex and Claude Code use native account information. Copilot, Antigravity, Grok and OpenCode require CC Switch to confirm exactly one available direct OAuth profile. Other engines, API keys and unverified accounts are skipped. Use **Check & Refresh** in engine configuration to obtain an initial reading.
- **Quota sources per engine**:
  - **Codex / Grok CLI**: Piggybacks on the model-probe connection.
  - **Claude Code**: Queries the Agent SDK `/usage` control method.
  - **GitHub Copilot**: Reads account quota pools from the Copilot CLI SDK service.
  - **Antigravity**: Parses built-in CLI `/usage` output across active model pools.
  - **Cursor**: Runs `/usage` inside an isolated empty temp directory once native command completion warms up (`cursor.quotaWarmupMs`, default `5000` ms), reporting Included, Auto, and API usage shares.
  - **OpenCode**: Reads 5-hour, weekly, and monthly Go quotas from a loopback-only OpenCode CLI server when linked to an OpenCode Console workspace with Go quota.
  - **ZCode**: Queries the read-only official personal GLM Coding Plan endpoint (`bigmodel` or `zai`); disable with `zcode.codingPlanQuota: false` or override via a dedicated `DSH_*_KEY` host environment variable.
- **Local cache**: `native-quota.json` in the plugin data directory stores the last successful reading. It remains available after restart or a failed automatic refresh.

---

<a id="handoff-and-notes"></a>
## 4. Context Handoff, Shared Notes & Session References

### 4.1 Bounded Context Handoff (`dsh.handoff.v2`)

DSH and external engines share the same handoff strategies. Together writes a bounded `dsh.handoff.v2.json` envelope and paged transcript under the session's handoff directory when a switch needs a handoff.

Select your preferred handoff strategy (`handoff.mode`) in **Settings → Agent Engine → Collaboration & Handoff**:

| Handoff Mode | Best For | Carrier & Fallback Order |
| :--- | :--- | :--- |
| **`auto` (Recommended)** | Everyday multi-agent workflows | Uses fresh session notes first (default 30 min window) → summary by the previous engine → deterministic local digest fallback. |
| **`summary`** | Distilling shared history when switching | Asks the previous engine for a bounded brief, falling back to a local digest if the source is unavailable or times out. |
| **`notes`** | Explicit checkpoint-driven workflows | Carries curated shared session notes plus a bounded recent transcript tail. |
| **`minimal`** | Ultra-low-latency switching or huge transcripts | Sends only a lightweight reference. External engines can page history with `dsh_context_read`; DSH receives a transcript file reference. |

- **Returning to DSH**: Together keeps history that already fits the handoff budget. Otherwise it replaces only the model-visible history with a checkpoint from the chosen strategy and keeps the original events. If the selected DSH model declares a context window, Together also reserves space for output and input before sizing that checkpoint. An oversized new input or fixed prompt cannot be repaired by shortening old history.
- **No duplicate summary request**: While an external engine runs, Together blocks DSH's automatic summary call before it reaches a provider. Official hosts without a per-turn compaction switch can still record a skipped attempt. Ordinary native DSH compaction is unchanged; when DSH is the previous engine, the selected handoff strategy can explicitly ask it to summarize.
- **Hot native resumption**: Switching DSH → Codex → Claude → back to **Codex** resumes the exact native Codex thread bound earlier and appends only the delta turns that occurred while away, preserving native KV cache locality.

### 4.2 Cross-Harness Shared Notes (`dsh_notes_*`)

Every managed external harness and native DSH share durable notes backed by a live **Shared Notes** panel in the right sidebar:

- **`scope: "session"` (default)**: Tracks current goals, decisions, modified paths, blockers, and next actions for this conversation.
- **`scope: "project"`**: Stores verified, reusable cross-session repository facts, architecture constraints, and environment pitfalls.
- **Tools & capacity**: Exposes `dsh_notes_read` (16 KiB byte-paged reads & keyword filtering), `dsh_notes_append` (timestamped checkpoints), and `dsh_notes_write` (compact full replacement, capped at **64 KiB** per file).

### 4.3 Lightweight `@session` Mentions & `dsh_session_query`

- With `lightweightSessionReferences: true` (default), `@session` mentions in user prompts pass a compact `@sessionId` pointer and retrieval hint instead of dumping full historical transcripts into the prompt.
- External engines use **`dsh_session_query`** over session-bound MCP connections. Together lists and forwards it only when the host provides the query service and the current Agent admits the tool. Global active-session connections do not expose cross-session queries.
  - `action: "search"`: Full-text search across conversations in the current working directory (filterable by `role: "user" | "assistant"`, returning session IDs, titles, message `seq`, and short excerpts).
  - `action: "read"`: Paged reading (up to 12 KiB per page) of any loadable session by exact `sessionId` across workspaces, supporting `throughSeq` anchoring and `nextCursor` pagination.

On DSH 0.3, tool search plugins that honor `togetherHost.isExternalToolTurn(agent)` defer discovery only on native turns. External turns publish tools from their own snapshot and sharing settings.

### 4.4 Mid-Turn Steering

Sending a follow-up message while an external turn is still running steers the active turn according to each runtime's protocol:
- **Codex**: Injects directly into the active turn via `turn/steer`.
- **Claude Code**: Streams into the retained active SDK session connection.
- **ACP Harnesses**: Sends `session/cancel` to the active prompt (waiting up to `steerCancelTimeoutMs`, default `10000` ms) and immediately continues with the new instruction inside the **same native session and DSH turn**.
- **ZCode**: Queues the message cleanly in the DSH inbox and runs it as the next sequential turn once the active turn settles.

---

<a id="tools-and-approvals"></a>
<a id="review-approvals"></a>
## 5. DSH Tool Sharing, Unified Permissions & AI Auto Approval

### 5.1 Sharing DSH Tools & Skills with External Agents

In **Settings → Agent Engine → Collaboration & Handoff**, select any host DSH plugin tools to expose to external agents:

- **Automatic MCP bridging**: Selected DSH tools appear on external agents as `dsh_tool_<name>` over a managed local MCP bridge (e.g., web reading, paper search, `remote_*` host execution, image generation), preserving structured outputs and image attachments.
- **Deliverables & Intelligent UI (GenUI)**:
  - Sharing `present` lets external agents publish final file deliverables directly into the DSH turn footer.
  - Sharing `render_ui` / `artifact` (or reading the `genui` skill) lets external agents render rich interactive GenUI views inline.
- **Built-in bridge helpers**: Provides `dsh_open_file` (open files in the DSH sidebar), `dsh_job_run` / `dsh_job_output` / `dsh_job_kill` (background builds/tests), `dsh_goal_update`, and `dsh_skill_read` (load full host `SKILL.md` bodies on demand).

### 5.2 Four-Stage Permission Evaluation Order

Every gated action — whether a native permission prompt from an external harness or a shared DSH tool call — passes through one deterministic pipeline:

1. **Denylist rules**: Matching commands or tool calls are rejected immediately.
2. **Allowlist rules & exact tool exemptions**: Known safe patterns pass; unclassified third-party DSH plugin tools require **exact tool-name selection** and are never waived by broad text wildcards.
3. **AI Auto-Approve Reviewer**: When the session uses the **Auto Approve (`auto-approve`)** permission preset, the configured review model evaluates the call in context — auto-approving low-risk reads, edits, builds, and tests with visible risk badges and written reasoning on the tool card while escalating risky operations.
4. **Human approval prompt**: Unmatched or escalated requests surface in DSH's native approval UI.

> **Trigger scope**: In **Settings → Permissions & Approvals**, **Native requests only** (default for new installs) reviews permission prompts raised by external harnesses plus gated cross-boundary calls (`mcp__` prefixes and `web_fetch` / `web_search` when `network: false`). Switching to **Proactive review** (`reviewNativeTools: true`) also screens effectful native DSH tools such as `bash` and `write`.

In **Native requests only** mode, built-in tools such as `read`, `glob`, `skill` and `bash` follow DSH policy whether the host registers them globally or through an agent preset. An agent that replaces `read` with its own tool does not inherit that exemption. Together reviews the replacement as an unclassified tool.

The **Review model** selectors refresh when DSH applies a provider or model catalog change. A refresh keeps the selected model and unsaved rules; the list does not wait for the catalog cache to expire.

### 5.3 Fault Tolerance, Audit Log & Custom Profile Wiring

- **Retries & fallback policy**: Set **Max review attempts** to `1–5` (default `2`). Retries apply to the review, not the tool action. If the review service times out or fails, choose whether to ask a human, deny this call and return the error to the agent, or allow eligible native requests. Unclassified plugin tools never fail open.
- **Deny this call and return the error to the agent**: The tool does not run. The agent can continue other work or ask for help if blocked. A service failure is not a user rejection. Claude Code and ZCode receive the denial reason directly. Codex attempts to deliver it in the active turn and still records a tool error if steering is unavailable. For ACP engines that can return only a rejection option, Together sends the diagnostic at most once in the same session and DSH turn if the native prompt ends with `end_turn`. It never replays the command. Cancellation and explicit denial do not trigger this follow-up.
- **Local audit trail**: Together records actions, review routes, retries and outcomes by UTC start month. Reviews remain searchable after a restart. Recent verdicts from the same session can inform model review but grant no permissions. The Host caches up to 50 reviews per session for the 32 most recently accessed sessions by default (`reviewCacheSessions`). The first lookup waits for a worker to index the logs in chunks. Later reads index appended data.
- **Custom Profile presets**: On startup, if the host defines a standard `sandbox: workspace-write` + `approval: ask` preset without an `auto-approve` entry, DSH Together injects **Auto Approve** into the composer permission menu automatically. For custom Profiles with different preset IDs, add those IDs to `config.autoApprovePresets`.


### 5.4 Shared Tool Cards and Original Results

Together records the original tool name, arguments, complete result blocks and presentation metadata when an admitted shared tool executes. The MCP text response includes a unique result marker. When the native Harness returns that marker, Together verifies the executing Session, turn and display owner before restoring the tool card. A direct call retains its native ID; a wrapper containing several shared calls gets a separate display-only card for each actual execution. Tools are not executed again for display or replay.

Root sessions and projected native children publish standard tool events; configured members retain results in their replay-only activity view. Registered plugin tool views can use the original content and metadata, including image attachment references. A successful MCP result is not confirmation that a GUI rendered. Missing markers, invalid receipts and unsupported content keep the native output; member views requiring their own child slots still use the existing plain-row fallback. Tools must remain enabled and pass the normal DSH approval chain.

---

<a id="team-and-subagents"></a>
## 6. Cross-Harness Teamwork & Native Subagent Projection

### 6.1 Configured Cross-Harness Specialist Roles

In **Settings → Agent Engine → Team Members**, create reusable specialist templates backed by **DSH**, **Codex**, **Claude Code**, **ZCode**, or an ACP Harness (**GitHub Copilot**, **OpenCode**, **Antigravity**, **Cursor**, **Grok CLI**, **Kimi Code**). A member may not launch the product's own subagents: Codex and Claude Code have them turned off, ZCode sessions are created without its `Agent` and `Task` tools, and an ACP member's launch is refused when the product asks permission for it. An ACP product that starts a subagent without asking cannot be stopped this way.

- **Per-role configuration**: Set display name, role description, backing harness, model, reasoning effort, allowed tools, concurrency cap, and system instructions. The picker follows DSH model-registry changes and shares native catalog refresh results with Harness settings and the conversation picker. Opening an external role rechecks its catalog; externally managed CLIs do not continuously push catalog changes. A saved model missing from a successful catalog remains selected but marked unavailable until you replace it.
- **Lead-agent delegation tools**: When authorized to delegate, any lead agent can call:
  - `list_team_members`: Inspect configured specialist roles and model routes.
  - `spawn_team_member`: Launch a continuable child agent that notifies the lead upon completion. If the lead is busy with an external harness, it automatically picks up pending reports and completion notices once idle. Reports claimed alongside a hidden prompt wait for a regular turn and stay out of the hidden request.
  - `get_team_member_output` / `send_message` / `interrupt_team_member`: Read paged output, send follow-up instructions, or interrupt an active child turn. If an external lead receives the complete output in the same turn and Together can identify the queued completion notice, that notice does not wake the lead again. A member that finishes later still wakes the lead. Partial or uncertain reads and separate reports keep their notifications.
  - `team_task_create` / `list` / `get` / `update`: Coordinate task dependencies and advisory `write_scopes` on the CAS-protected shared Team task board.
- **Kimi Code members**: Explicitly choose **Automatic approval** in the member settings. Child sessions cannot answer native approval requests by default, and Together does not enable approval on your behalf. Kimi Code can lead a team or serve as a regular member, but it does not support `task-only`.
- **Blind-review isolation (`contextMode: "task-only"`)**: Passing `contextMode: "task-only"` to `spawn_team_member` runs the child on an isolated text-only route with zero workspace file access or tools — ideal for blind manuscript/code review or unbiased ranking.

A native member’s chat shows narration and tool calls in order. Each call uses the card the Desktop registered for that tool, the same card a root-session call gets, so a read file opens from its card and edits show their diff; a tool without a registered card, or a card that cannot render a recorded call, keeps a plain row with expandable argument and result previews. Verified shared results retain original content and metadata; other native cards use the common metadata derivation. Opening a running turn shows its current progress without waiting for another assistant message. Reopening a completed turn shows the recorded process. DSH displays calls the native Harness already handled; it does not run them again.

Native permission requests send the attempted action supplied by the Harness to the DSH reviewer. A member's tool card shows its own review status and verdict, including when reopened. Older review records without a call ID cannot be attached to a specific card.

### 6.2 Automatic Projection of External Native Subagents & Background Jobs

Even without configured team templates, whenever an external harness spawns its **own native subagents**, DSH Together automatically projects them into DSH's native workspace UI:

- **Visual Task Management Tree**: Native subagents spawned by Claude Code (`Agent` / `Task` calls) and Codex appear live as child nodes inside DSH's right-sidebar **Task Management Tree**, displaying parent-child topology, active tool status, and summaries.
- **Per-product coverage**: Claude Code subagents stream into their child session. Codex subagent threads are read from the rollout store while the parent turn runs (every 1.5 seconds) and their calls use the same DSH cards as live Codex items. ZCode relays a subagent's calls into the parent session, where they appear inline. ACP Harnesses (Antigravity, Cursor, OpenCode, GitHub Copilot, Grok, Kimi Code) report only the launching call and its result, so a recognized launch is shown as a `subagent_task` card in the subagent group without the subagent's own steps.
- **Background Jobs bar**: Claude Code background tasks and `Monitor` jobs synchronize live into DSH's **Background Jobs** panel with elapsed runtime and one-click cancellation.


### 6.3 Native Plans and Todos

Together displays ACP v1 `plan` notifications, Codex `turn/plan/updated`, successful `TodoWrite` / `todo_write`, Antigravity `update_steps`, and Claude `TaskCreate` / `TaskUpdate` / `TaskList` through DSH's todo list. These are observed snapshots, not new DSH tool executions. A successful empty snapshot clears the list; repeated or failed results do not update it. Native parallel `in_progress` items remain parallel. Unsupported states such as `blocked` or `failed` stay in the original tool record instead of becoming completed tasks.

Each root, configured member and projected child owns its own todo events. Incremental Claude task IDs are restored only within the same Session directory and native Harness binding; a new binding never inherits another thread's task IDs. Restoration alone does not publish an old list. This display sync does not schedule work, create Team task-board entries, or change background-job and subagent lifecycles. A child without a native task event has no inferred todo list.

---

<a id="configuration"></a>
## 7. Cordis Profile Configuration Reference

Most everyday settings can be configured live in **Settings → Agent Engine**. For declarative deployments in `cordis.yml` or profile overlays, `dsh-harness-together` accepts the following schema:

### 7.1 Global, Handoff & Team Settings

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `newConversation.harness` | `HarnessId` | `'dsh'` | Default harness for new conversations without sidecar state (legacy alias: `defaultHarness`). |
| `newConversation.mode` | `'default' \| 'plan'` | `'default'` | Default mode for new conversations (legacy alias: `defaultMode`). |
| `handoffRoot` | `string` | `'.dsh/handoffs'` | Workspace-relative or absolute directory storing session bindings and handoff files. |
| `maxHistoryMessages` | `number` | `200` | Maximum prior DSH messages scanned into a handoff document. |
| `lightweightSessionReferences` | `boolean` | `true` | Rewrite `@session` mentions into compact `@sessionId` pointers + `dsh_session_query` hints. |
| `modelProbeWarmup` | `boolean` | `false` | Probe enabled non-ACP model catalogs during plugin startup. |
| `modelInsightsRefreshHours` | `number \| false` | `168` | Hours between background model-insight snapshot updates (`1–720`), or `false` for bundled-only. |
| `cliInstallTimeoutMs` | `number \| false` | `1200000` | Total deadline in milliseconds for downloading, extracting and verifying a CLI. Set to `false` to disable new installs without changing the selected runtime. |
| `cliDownloadIdleMs` | `number` | `20000` | Per-request progress deadline in milliseconds. Resets every 256 KiB for npm or every chunk for other sources. |
| `cliDownloadParallelism` | `number` | `6` | Maximum simultaneous parts for digest-pinned files with range support (integer `1–8`). |
| `pluginUpdateTimeoutMs` | `number` | `15000` | Deadline in milliseconds for an authenticated, user-requested GitHub Release check, including the response body. |
| `autoApprovePresets` | `string[]` | `['auto-approve']` | Permission preset IDs answered by the AI auto-approve reviewer. |
| `gatedToolPrefixes` | `string[]` | `['mcp__']` | Tool-name prefixes routed through DSH's approval chain. |
| `reviewNativeTools` | `boolean` | `true` | Enable proactive review of effectful native DSH tools (toggleable in Settings UI). |
| `network` | `boolean` | `false` | Allow network tools (`web_fetch`, `web_search`) in sandboxed turns without prompting. |
| `handoff.mode` | `'auto' \| 'summary' \| 'notes' \| 'minimal'` | `'auto'` | Cross-harness handoff carrier strategy. |
| `handoff.summaryBudgetTokens` | `number` | `1200` | Target token budget for generated handoff summaries (`256–65536`). |
| `handoff.summaryTurnTimeoutMs` | `number` | `20000` | Timeout in ms for a summary-generation call before digest fallback. |
| `handoff.notesFreshnessMs` | `number` | `1800000` | Freshness window in ms for preferring session notes in `auto` mode. |
| `handoff.transcriptTailKiB` | `number` | `256` | Max size in KiB of the exported paged transcript tail. |
| `handoff.envelopeCapKiB` | `number` | `64` | Hard cap in KiB on the inline handoff envelope. |
| `handoff.injectUnifiedSkill` | `boolean` | `true` | Materialize the unified handoff skill into external harnesses' skills directories. |
| `handoff.injectNotesSkill` | `boolean` | `true` | Materialize the `dsh-federated-notes` skill into external harnesses' skills directories. |
| `team.maxDepth` | `number` | `3` | Maximum delegation depth for configured team members (`1–16`). |
| `team.outputPageChars` | `number` | `12000` | Max characters returned per `get_team_member_output` page (`256–65536`). |
| `team.catalogPageSize` | `number` | `50` | Max roles returned per `list_team_members` page (`1–128`). |

### 7.2 Per-Harness Adapter Settings

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| **`codex.enabled`** | `boolean` | `true` | Expose Codex in the model picker. |
| **`codex.launchMode`** | `'system' \| 'bundled'` | `'system'` | Run local Codex or the separately prepared compatibility version. |
| **`codex.binaryPath`** | `string` | Resolved from `PATH` | Absolute path to `codex` in `system` mode. |
| **`codex.home`** | `string` | `~/.codex` | Dedicated `CODEX_HOME` directory for isolated managed processes. |
| **`codex.attachedOwner`** | `boolean` | `true` | Delegate turns over local IPC when another desktop Codex client owns the thread. |
| **`codex.model` / `codex.effort`** | `string` | Native config | Default model ID and reasoning effort overrides. |
| **`codex.stallMs`** | `number` | `60000` | Silence threshold in ms before polling the turn record for liveness/catch-up. |
| **`codex.recoverDeadlineMs`** | `number` | `600000` | Maximum ms a reconnected app-server follows an in-flight turn record. |
| **`claude.enabled`** | `boolean` | `true` | Expose Claude Code in the model picker. |
| **`claude.model` / `claude.effort`** | `string` | Native config | Default model ID and reasoning effort overrides. |
| **`claude.modelOverrides`** | `Record<string, string>` | `{}` | Map Claude capability profiles to concrete gateway model IDs. |
| **`zcode.enabled`** | `boolean` | `true` | Expose ZCode in the model picker. |
| **`zcode.binary` / `zcode.home`** | `string` | Auto-probed | Explicit path to `zcode.cjs` or the `.zcode` installation root. |
| **`zcode.codingPlanQuota`** | `false \| { platform, apiKeyEnv, timeoutMs? }` | Auto-detected | Disable plan quota lookup (`false`) or specify `bigmodel` / `zai` + `DSH_*_KEY` env var. |
| **`<acp>.enabled`** | `boolean` | `true` (shown when installed) | Applies to `copilot`, `opencode`, `antigravity`, `cursor`, `grok`, `kimi`. Explicit `false` locks it off. |
| **`<acp>.binaryPath`** | `string` | Resolved from `PATH` | Absolute path to the vendor CLI binary. |
| **`<acp>.model`** | `string` | Native CLI default | Optional default model ID override. |
| **`<acp>.startupTimeoutMs`** | `number` | `45000` for Kimi Code, `15000` otherwise | ACP handshake and session startup timeout in ms. |
| **`<acp>.steerCancelTimeoutMs`** | `number` | `10000` | Timeout in ms waiting for `session/cancel` during mid-turn steering. |
| **`cursor.quotaWarmupMs`** | `number` | `5000` | Warmup delay in ms before submitting `/usage` in background Cursor quota probes. |
| **`<harness>.env`** | `Record<string, string>` | `{}` | Extra environment variables passed to the managed child process after credential scrubbing. |
| **`<harness>.disposeGraceMs`** | `number` | `3000` | Grace period in ms between gentle termination and forced kill. |

**Minimal `cordis.yml` example:**

```yaml
plugins:
  dsh-harness-together:
    newConversation:
      harness: dsh
      mode: default
    handoff:
      mode: auto
    codex:
      launchMode: system
    claude:
      enabled: true
```

---

<a id="troubleshooting"></a>
<a id="understand-the-implementation"></a>
<a id="known-limitations-and-deferred-work"></a>
## 8. Storage Layout, Diagnostics & Troubleshooting

### 8.1 Sidecar & Data Directory Layout

DSH Together preserves the standard DSH Session JSONL format without custom breaking event types, storing routing bindings and caches in sidecars:

| Path | Purpose |
| :--- | :--- |
| `<workspace>/.dsh/handoffs/<sessionId>/state.json` | Active harness, mode, model selection, and bound native session IDs for this conversation. |
| `<workspace>/.dsh/handoffs/<sessionId>/dsh.handoff.v2.json` | Latest bounded handoff envelope and paged transcript export. |
| `<handoffDirectory>/native-tasks/<bindingHash>.json` | Same-binding incremental native task IDs and last observed states. |
| `<handoffDirectory>/shared-tool-results/<uuid>.json` / `<uuid>.owner` | Original shared-tool result and its exclusive display owner; retained with the Session sidecars. |
| `~/.dsh/federated-harness/settings.json` | Persisted UI settings: engine toggles/order, appearance, shared tools, auto-approval rules, and runtime paths. |
| `~/.dsh/federated-harness/catalog-cache.json` | Last successful model catalog snapshot per external harness. |
| `~/.dsh/federated-harness/native-quota.json` | Last successful native subscription plan quota snapshot per harness. |
| `~/.dsh/federated-harness/model-insights.json` | Cached model capability rankings and catalog pricing snapshot. |
| `~/.dsh/federated-harness/sessions/<sessionId>/notes.md` | Shared cross-harness session notes for a single conversation. |
| `~/.dsh/federated-harness/projects/<projectHash>/notes.md` | Durable cross-session project notes keyed to the workspace path. |
| `~/.dsh/federated-harness/auto-approve-audit.jsonl` | Read-only legacy log. Together neither appends to it nor removes it. |
| `~/.dsh/federated-harness/auto-approve-audit.jsonl.d/` | `YYYY-MM.jsonl` holds new reviews; `offsets-v1.sqlite` is a rebuildable offset index. Logs may contain sensitive action arguments. Monthly rotation does not delete history. To reclaim space, quit the app and move the legacy log or completed months you no longer need to query into protected archival storage. Archived records are not searchable. |

### 8.2 Built-in Diagnostics

1. **Runtime & Quota Check**: Open **Settings → Agent Engine → General → Engine configuration**, expand any harness, and click **Check & Refresh** to inspect the resolved binary path, detected CLI version, discovered models, and any quota diagnostic message (also shown when hovering the picker's refresh button).
2. **Instruction Debugging**: Enable **Instruction debugging** under **Settings → General** to record traceable snapshots of injected system rules, handoff envelopes, skill directories, and bridged tool manifests per turn.

### 8.3 Common Questions & Operational Boundaries

- **Q: What does Together recover when a Codex conversation resumes?**
  - **A**: Together uses matching item IDs in recent Codex history to recover only the unseen tail. This does not rerun tools or rewrite existing DSH records. Without a match, Together does not import that history.
- **Q: What error code identifies an interrupted external turn?**
  - **A**: When an external engine reports an interrupted turn and DSH did not cancel it, the session records `FEDERATED_HARNESS_INTERRUPTED`. The code does not identify the cause or trigger native LLM request retries.
- **Q: I installed the Cursor / Antigravity desktop IDE — why doesn't it show up as ready?**
  - **A**: Prepare `agent` (Cursor) or `agy` (Antigravity) under **Runtime component**, configure the account as required by the publisher, and select **Detect and refresh**. A desktop IDE alone is not enough.
- **Q: Why does an ACP engine report a version but no models?**
  - **A**: A version number alone does not confirm ACP support. Check the displayed executable path and select **Detect and refresh**. Quick setup marks a component reusable only when that check returns a nonempty native model list from the selected component. Cached and fallback lists do not count. Errors identify the failed step: starting the program, initializing ACP (`initialize`), creating a session (`session/new`) or reading models. Cursor first tries `cursor/list_available_models` to read models directly. A sign-in request appears separately.
- **Q: Why can't I find a ZCode CLI installer?**
  - **A**: ZCode has no standalone CLI; DSH Together drives the agent core bundled inside **ZCode Desktop**. See [ZCode configuration](#zcode-zcode).
- **Q: `codex` fails to launch on Windows even though `codex` works in my terminal?**
  - **A**: Ensure `codex` resolves to a native Windows `codex.exe` (not a `.cmd` wrapper or a WSL Linux binary). After installing a new CLI, click **Check & Refresh** or restart DSH Desktop once so updated Registry `PATH` entries are picked up.
- **Q: A third-party Claude gateway rejects requests on newer Claude models with a message-role error?**
  - **A**: Map the profile to your gateway's concrete model ID via `claude.modelOverrides` so the SDK uses strict `user` / `assistant` message framing.
- **Q: Do turns started directly inside an external terminal/IDE automatically appear in DSH?**
  - **A**: No — DSH Together projects and persists turns initiated from DSH. If a turn is cancelled mid-flight after a native tool has already modified files, **the workspace filesystem and Git state remain authoritative** (the plugin never rolls back on-disk edits).

### 8.4 Terminal External-Harness Error Codes

Uncancelled native turn failures use the following stable categories. Structured codes, HTTP status and chained causes take precedence; unrecognized failures use `FEDERATED_HARNESS_FAILED`, not `UNKNOWN`. A tool returning an ordinary failure remains a tool result, not a failed Harness turn. An actual DSH cancellation remains aborted. Classification adds no automatic resubmission or retry budget; configured external members keep zero LLM retries.

| Code | Meaning |
| :--- | :--- |
| `FEDERATED_HARNESS_TIMEOUT` | Reported timeout or response deadline |
| `FEDERATED_HARNESS_TRANSPORT` | Connection, DNS or stream failure |
| `FEDERATED_HARNESS_AUTH` | Authentication or authorization rejection |
| `FEDERATED_HARNESS_RATE_LIMIT` | Rate limit |
| `FEDERATED_HARNESS_CONTEXT_LIMIT` | Context window exceeded |
| `FEDERATED_HARNESS_QUOTA` | Usage or billing quota exhausted |
| `FEDERATED_HARNESS_PROCESS_EXIT` | Observed process or stdout exit |
| `FEDERATED_HARNESS_PROTOCOL` | Malformed frame or unsupported RPC request |
| `FEDERATED_HARNESS_INTERRUPTED` | Native interruption without DSH cancellation |
| `FEDERATED_HARNESS_FAILED` | Unclassified terminal failure |
