<div align="center">

<img src="assets/together-color.svg" width="84" height="84" alt="DSH Together" />

# DSH Together

### **Switch agents. Keep the conversation. Orchestrate every coding agent in one place.**

Unite **DeepSeek Harness, Codex, Claude Code, ZCode, GitHub Copilot, OpenCode, Antigravity, Cursor, Grok CLI, and Kimi Code** inside a single conversation — shared ecosystem, seamless handoff, unified approvals, and cross-engine teamwork.

<p>
  <a href="README.md">简体中文</a> ·
  <strong>English</strong> ·
  <a href="#news">News</a> ·
  <a href="#extensions">Extensions</a> ·
  <a href="https://shkzhang.github.io/dsh-together/en.html">Website</a> ·
  <a href="docs/README.md">Full Docs</a> ·
  <a href="https://github.com/shkzhang/dsh-together/issues/new/choose">Feedback &amp; help</a>
</p>

<p>
  <a href="https://www.npmjs.com/package/dsh-harness-together"><img src="https://img.shields.io/npm/v/dsh-harness-together?style=flat-square&color=6366f1&label=npm" alt="npm version" /></a>
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-Plugin-6366f1?style=flat-square" alt="DeepSeek Harness Plugin" />
  <img src="https://img.shields.io/badge/Native%20Agents-10%20Engines-10b981?style=flat-square" alt="10 Native Agents" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="MIT License" /></a>
</p>

<br />

<img src="assets/working-harnesses.gif" alt="Live working indicator animations across native harnesses" width="92%" />

<br />
<br />

<img src="assets/demo-handoff.gif" alt="DSH Together live demo — switching engines mid-conversation in DeepSeek Harness Desktop" width="100%" />

</div>

<br />

<a id="news"></a>

## 📢 News

<table>
  <tr>
    <td width="64%" valign="top">
      <details open>
        <summary><strong>2026-12-31 · <a href="https://github.com/shkzhang/dsh-together/releases/tag/v0.1.29"><code>v0.1.29</code></a> · Automatic Suite Update Alerts, Cross-Workspace Sessions, Thinking Summaries &amp; Official Remote SSH / CC Switch Extensions</strong></summary>
        <ul>
          <li><strong>Automatic Suite Updates &amp; Refreshed Extensions Hub</strong>: Automatically checks for stable updates across Together and installed companion extensions, surfacing a unified top-level update dialog, per-extension update badges, and compact icon action buttons.</li>
          <li><strong>Launch Independent Sessions Across Workspaces</strong>: External agents can now spin up new standalone sessions in the current or another workspace upon user confirmation, making cross-repo parallel workflows effortless.</li>
          <li><strong>Thinking Summaries &amp; On-Demand Capability Discovery</strong>: Automatically summarizes long reasoning chains into clear progress checkpoints, paired with deferred tool discovery and companion skill resource reading so external agents scale cleanly to large plugin catalogs.</li>
          <li><strong>Remote SSH &amp; CC Switch Join Curated Extensions</strong>: Introduces <strong>Remote SSH (<code>v0.4.7</code>)</strong> for SSH remote development, full-auto directory sync, resource monitoring, and remote terminal/file tabs; <strong>CC Switch (<code>v0.4.7</code>)</strong>, powered by the open-source <a href="https://github.com/farion1231/cc-switch">farion1231/cc-switch</a> core (MIT), graduates to an official extension to manage providers, quotas, and MCP across 19 AI coding tools.</li>
        </ul>
      </details>
      <hr />
      <details open>
        <summary><strong>2026-12-28 · <a href="https://github.com/shkzhang/dsh-together/releases/tag/v0.1.28"><code>v0.1.28</code></a> · Full DSH 0.4.0 Support, Plugin-Level Capability Sharing, Auto Tool Summaries &amp; Cost Insights</strong></summary>
        <ul>
          <li><strong>Share Prompts &amp; Tools by DSH Plugin</strong>: Unified prompt and tool management lets you share an entire DSH plugin's prompt and tool bundle across external agents in one click; the Extensions hub now displays icons and descriptions with one-click coordinated updates.</li>
          <li><strong>Automatic Tool Execution Summaries</strong>: Generates concise human-readable descriptions for tool calls with multi-provider model translation, making long workflows effortless to follow.</li>
          <li><strong>Cost Control &amp; Seamless Forking</strong>: Added a Cost Control panel and cache countdown insights; branching or editing at any turn uses native session fork where supported and falls back to cut-aware notes and log handoff otherwise.</li>
          <li><strong>Companion Extensions Upgrade</strong>: All companion extensions now support DSH 0.4.0 stable, including <strong>Style Plus (<code>v0.20.5</code>)</strong> with wide-screen responsive start-page layouts and resizable column memory, plus <strong>Rewind</strong> in the Extensions hub.</li>
        </ul>
      </details>
      <hr />
      <details>
        <summary><strong>2026-12-24 · <a href="https://github.com/shkzhang/dsh-together/releases/tag/v0.1.26"><code>v0.1.26</code></a> · Fix Windows <code>dsh_job_run</code> Background Job Routing</strong></summary>
        <ul>
          <li><strong>Dynamic Shell Tool Resolution on Windows</strong>: <code>dsh_job_run</code> now detects the active shell tool from the DSH tool registry (preferring <code>pwsh</code> on Windows and <code>bash</code> on Unix with cross-fallback), fixing <code>unknown tool "bash"</code> errors when external harnesses launch background jobs on Windows.</li>
          <li><strong>Windows PowerShell Parameter Hints</strong>: Updated the MCP schema copy for <code>dsh_job_run</code> on Windows so external harnesses pass PowerShell-compatible commands.</li>
        </ul>
      </details>
      <hr />
      <details>
        <summary><strong>2026-12-24 · <a href="https://github.com/shkzhang/dsh-together/releases/tag/v0.1.25"><code>v0.1.25</code></a> · Shared Tool &amp; Session Search Reliability, DSH 0.4.0 Prerelease Support</strong></summary>
        <ul>
          <li><strong>Shared Tool &amp; Background Job Reliability</strong>: Fixed steering prematurely cancelling active tools and orphaned tool calls sticking in the running state, hardened async background-job (<code>dsh_job_run</code>) wakeup delivery, and shortened the MCP namespace to <code>dsh</code>.</li>
          <li><strong>High-Performance Local Session Search</strong>: Built a streaming on-disk SQLite FTS5 index for <code>dsh_session_query(search)</code> supporting both workspace-scoped and cross-workspace queries without triggering timeouts or Desktop OOM crashes on large histories.</li>
          <li><strong>DSH 0.4.0 Prerelease Compatibility &amp; Codex Fork Fix</strong>: Added compatibility with DSH <code>0.4.0-*</code> prereleases and updated handoff compaction; thanks to <a href="https://github.com/dayisi">@dayisi</a> for creating an isolated native Codex thread on DSH conversation forks (<a href="https://github.com/shkzhang/dsh-together/pull/17">PR #17</a>).</li>
        </ul>
      </details>
      <hr />
      <details>
        <summary><strong>2026-12-23 · <a href="https://github.com/shkzhang/dsh-together/releases/tag/v0.1.24"><code>v0.1.24</code></a> · New Extension: Style Plus</strong></summary>
        <p>Install and enable <a href="https://www.npmjs.com/package/@harness-together/style-plus"><strong>Style Plus</strong></a> in one click under <strong>Settings → Agent Engine → Extensions</strong> to upgrade visual hierarchy and desktop ergonomics across DSH and Together:</p>
        <ul>
          <li><strong>Layered Frame &amp; Global Glass Materials</strong>: Switch between <strong>Layered</strong> and <strong>Classic</strong> frames and apply <strong>Solid</strong>, <strong>Frosted glass</strong>, or <strong>Liquid glass</strong> materials with crisper user-bubble contrast in both light and dark modes.</li>
          <li><strong>Together Constellation Sync</strong>: Automatically activates the Together Prism palette, orbital constellation canvas, and active-engine ambient glow whenever Together is enabled.</li>
          <li><strong>Bento Start Page &amp; Rail Reminders</strong>: Modular start-page widgets display 30-day token heatmaps, cross-engine usage, and recent threads; left-rail reminders filter out internal subagent noise, with full inline settings inside Extensions.</li>
        </ul>
      </details>
      <hr />
      <details>
        <summary><strong>2026-12-18 · <a href="https://github.com/shkzhang/dsh-together/releases/tag/v0.1.20"><code>v0.1.20</code></a> · Kimi Code and richer model details</strong></summary>
        <p>Switch to <strong>Kimi Code</strong> without leaving your conversation. The model picker now shows context length, supported input types and available reasoning effort levels.</p>
        <p>After editing an engine path, select <strong>Detect and refresh</strong> to use the new path without restarting.</p>
      </details>
      <hr />
      <details>
        <summary><strong>2026-12-18 · <a href="https://github.com/shkzhang/dsh-together/releases/tag/v0.1.19"><code>v0.1.19</code></a> · Introducing Intelligent UI and Quick setup</strong></summary>
        <p>Enable <a href="https://www.npmjs.com/package/@harness-together/intelligent-ui"><strong>Intelligent UI</strong></a> under <strong>Settings → Agent Engine → Extensions</strong> to interact with charts right in the conversation. Try asking:</p>
        <blockquote><p>My monthly budget is ¥10,000 and fixed costs take 40%. Show the breakdown in a donut chart. Give me a slider to adjust my savings rate and show how much I have left to spend as I move it.</p></blockquote>
        <p><strong>Quick setup</strong> finds engines you already have and helps you install new ones.</p>
        <p>Thanks to <a href="https://github.com/sudomarcma">@sudomarcma</a> for fixing unnecessary approval prompts for native tools in DSH 0.3 (<a href="https://github.com/shkzhang/dsh-together/pull/5">PR #5</a>).</p>
      </details>
      <hr />
      <details>
        <summary><strong>2026-12-16 · <code>v0.1.18</code></strong> · <strong>New Extensions: Goal Plus &amp; Smart Titles + Rich Extension Overviews</strong></summary>
        <p>Browse illustrated previews in <strong>Extensions</strong> and install the features you want:</p>
        <ul>
          <li><strong>Goal Plus</strong>: Set a goal and completion criteria with <code>/goal-plus</code>. The agent waits for background jobs to finish and can ask a second agent to check the result.</li>
          <li><strong>Smart Titles</strong>: Generate a title, summary and icon for each conversation. Choose from three suggested titles when you rename a thread.</li>
        </ul>
      </details>
      <hr />
      <details>
        <summary><strong>2026-12-15 · <code>v0.1.13</code></strong> · <strong>Extensions Hub &amp; First Extension: Side Chat</strong></summary>
        <p>Open <strong>Side Chat</strong> next to your main conversation to brainstorm or break down tasks. Refer to the main thread without interrupting the work in progress.</p>
      </details>
      <details>
        <summary><strong>2026-12-15 · <code>v0.1.13</code> – <code>v0.1.15</code></strong> · <strong>Built-in Update Check &amp; One-Click Updates</strong></summary>
        <p>Check for new versions and update Together in one click at the top of <strong>Settings → Agent Engine</strong>.</p>
      </details>
      <details>
        <summary><strong>2026-12-11 · <code>v0.1.10</code></strong> · <strong>Favorite Models &amp; Official Agent Teams Integration</strong></summary>
        <p>Pin models from different engines to <strong>Favorites</strong> for quick switching. You can also enable DSH’s <strong>Official Agent Teams</strong> for individual conversations.</p>
      </details>
    </td>
    <td width="36%" valign="top" align="center">
      <img src="assets/news-v0.1.29-en.png" alt="DSH Together v0.1.29 highlights: automatic suite update overlay, cross-workspace sessions, thinking summaries, and compact icon actions" width="100%" />
      <p align="center"><sub><strong>v0.1.29 Key Highlights</strong><br />Auto suite updates + Cross-workspace sessions + Thinking summaries</sub></p>
      <br />
      <img src="assets/ext-remote-ssh-en.png" alt="Remote SSH extension preview: SSH host management, full-auto directory sync, resource monitor, and remote terminal/file tabs" width="100%" />
      <p align="center"><sub><strong>New Extension: Remote SSH</strong><br />SSH remote dev + Auto directory sync + Remote terminal &amp; files</sub></p>
      <br />
      <img src="assets/ext-cc-switch-en.png" alt="CC Switch extension preview: manage providers, live quotas, MCP, and routing across 19 AI coding tools" width="100%" />
      <p align="center"><sub><strong>CC Switch Graduates to Official Extension</strong><br />19 tools providers + Live quotas + MCP &amp; failover routing</sub></p>
      <br />
      <img src="assets/news-v0.1.28-en.png" alt="DSH Together v0.1.28 highlights: plugin-level prompt and tool sharing, automatic tool summaries, cost insights, and native fork" width="100%" />
      <p align="center"><sub><strong>v0.1.28 Key Highlights</strong><br />Plugin-level sharing + Auto summaries + Cost &amp; Fork</sub></p>
      <br />
      <img src="assets/news-style-plus.png" alt="Style Plus live interface: Layered layout, Liquid glass material, Together orbital constellation canvas, and Bento start-page dashboard" width="100%" />
      <p align="center"><sub><strong>Style Plus Live Interface</strong><br />Layered frame + Liquid glass + Together constellations &amp; Bento home</sub></p>
    </td>
  </tr>
</table>

<br />

## Highlights

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🌐 Orchestrate Every Agent, Share the DSH Ecosystem</h3>
      <p>Drive <strong>10 native coding agents</strong> from one DeepSeek Harness Desktop surface. Share DSH plugins, tools, and skills with external agents in one click while keeping each agent's native runtime, subscription, hooks, and MCP intact.</p>
    </td>
    <td width="50%" valign="top">
      <h3>🔗 Seamless Multi-Agent Handoff</h3>
      <p>Switch engines mid-thread — <strong>plan with DeepSeek → code &amp; test with Codex → review with Claude Code</strong>. Automatic handoff briefs and shared notes carry context cleanly, with per-reply engine &amp; model badges.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🛡️ Unified Permissions &amp; AI Auto Approval</h3>
      <p>One safety policy governs every agent: risky operations surface in a single approval flow, while routine edits, builds, and tests are reviewed and auto-approved by an AI reviewer.</p>
    </td>
    <td width="50%" valign="top">
      <h3>👥 Cross-Harness Agent Teamwork</h3>
      <p>Configure reusable specialist roles across different engines (such as a Codex reviewer, Claude architect, or DeepSeek fast researcher) so your lead agent can delegate across harnesses.</p>
    </td>
  </tr>
</table>

<br />

## 10 Supported Native Agents

<div align="center">
<table>
  <tr>
    <td align="center" width="96"><img src="assets/icons/dsh.svg" width="40" height="40" alt="DSH" /><br /><sub><strong>DSH</strong></sub></td>
    <td align="center" width="96"><img src="assets/icons/codex.svg" width="40" height="40" alt="Codex" /><br /><sub><strong>Codex</strong></sub></td>
    <td align="center" width="96"><img src="assets/icons/claude-color.svg" width="40" height="40" alt="Claude Code" /><br /><sub><strong>Claude</strong></sub></td>
    <td align="center" width="96"><img src="assets/icons/zcode.svg" width="40" height="40" alt="ZCode" /><br /><sub><strong>ZCode</strong></sub></td>
    <td align="center" width="96"><img src="assets/icons/copilot.svg" width="40" height="40" alt="GitHub Copilot" /><br /><sub><strong>Copilot</strong></sub></td>
    <td align="center" width="96"><img src="assets/icons/opencode.svg" width="40" height="40" alt="OpenCode" /><br /><sub><strong>OpenCode</strong></sub></td>
    <td align="center" width="96"><img src="assets/icons/antigravity.svg" width="40" height="40" alt="Antigravity" /><br /><sub><strong>Antigravity</strong></sub></td>
    <td align="center" width="96"><img src="assets/icons/cursor.svg" width="40" height="40" alt="Cursor" /><br /><sub><strong>Cursor</strong></sub></td>
    <td align="center" width="96"><img src="assets/icons/grok.svg" width="40" height="40" alt="Grok CLI" /><br /><sub><strong>Grok CLI</strong></sub></td>
    <td align="center" width="96"><img src="assets/icons/kimi.svg" width="40" height="40" alt="Kimi Code" /><br /><sub><strong>Kimi Code</strong></sub></td>
  </tr>
</table>
</div>

---

## Visual Spotlight

### 1. Unified 10-Engine Picker, Side Model Cards & Hover Plan Quotas
Open the picker (or run `/harness`) to switch between 10 engines, models and reasoning levels. Hover over a model to see its **Overall / Coding / Agent / Text** rankings and relative cost within its engine on the **model info card**. Show plan quotas in the picker footer or on the card. In Favorites, the quota follows the model you hover over or focus.

<p align="center">
  <img src="assets/demo-picker-tour.gif" alt="Live tour across native harnesses and side-by-side model capability/cost cards" width="96%" />
</p>

<table>
  <tr>
    <td width="58%" valign="top">
      <img src="assets/focus-model-picker.png" alt="Spotlight: GPT-6.2-Sol model capability &amp; relative cost card beside the engine picker" width="100%" />
      <p align="center"><strong>10-Engine Picker &amp; Model Info Card</strong><br /><sub>Inspect context window, 4 capability leaderboards, relative cost, and reasoning depth side by side.</sub></p>
    </td>
    <td width="42%" valign="top">
      <img src="assets/focus-picker-quota.png" alt="Spotlight: Picker footer quota rings with hover multi-window reset popover" width="100%" />
      <p align="center"><strong>Live Plan Quotas &amp; Hover Breakdown</strong><br /><sub>Hover to inspect 5h / 7d multi-pool remaining balances and exact reset dates.</sub></p>
    </td>
  </tr>
</table>

### 2. True Multi-Agent Relay in One Thread
Codex edits source files and passes `npm test`; DSH picks up the exact same thread to summarize changes and update docs — diff cards, tool traces, and engine badges all stay on one clean timeline.

<p align="center">
  <img src="assets/focus-handoff-relay.png" alt="Spotlight: Codex diff card and DSH handoff summary in one thread" width="80%" />
</p>

### 3. AI Auto Approval with Transparent Risk Reasoning
An AI reviewer evaluates tool calls in context — automatically approving low-risk commands with clear reasoning while keeping risky operations safely gated.

<p align="center">
  <img src="assets/focus-auto-approve.png" alt="Spotlight: AI auto-approval risk assessment and reasoning card" width="86%" />
</p>

### 4. Cross-Harness Team Roles & External Subagent Tree Projection
Configure reusable specialist roles across Claude Code, DSH, and Codex — while native subagents and background monitor jobs spawned by external harnesses automatically map into DSH's Task Management Tree and Background Jobs bar.

<table>
  <tr>
    <td width="54%" valign="top">
      <img src="assets/focus-team-members.png" alt="Spotlight: Cross-harness team member configuration" width="100%" />
      <p align="center"><strong>Cross-Harness Team Roles</strong><br /><sub>Combine Claude Code, DSH, and Codex specialists with custom permissions &amp; concurrency.</sub></p>
    </td>
    <td width="46%" valign="top">
      <img src="assets/focus-subagent-tree.png" alt="Spotlight: External harness subagents mapped into DSH Task Management Tree and Background Jobs" width="100%" />
      <p align="center"><strong>External Subagents Mapped to DSH Tree</strong><br /><sub>Track external harness subagent topology and background runtimes right inside DSH.</sub></p>
    </td>
  </tr>
</table>

### 5. Native Appearance, Engine Ordering & DSH Tool Sharing

<table>
  <tr>
    <td width="34%" valign="top">
      <img src="assets/focus-appearance.png" alt="Spotlight: Quota styles, picker layouts, and working logo animations" width="100%" />
      <p align="center"><strong>Look, Charts &amp; Motion</strong><br /><sub>Customize quota rings/bars, model card charts, and Bounce/Spin/Breathe animations. While responses stream, working icons update with their own rows.</sub></p>
    </td>
    <td width="33%" valign="top">
      <img src="assets/focus-settings-engines.png" alt="Spotlight: Engine management and drag-to-reorder settings" width="100%" />
      <p align="center"><strong>Engine Ordering</strong><br /><sub>Toggle &amp; drag to reorder all 10 engines with one click.</sub></p>
    </td>
    <td width="33%" valign="top">
      <img src="assets/focus-handoff-tools.png" alt="Spotlight: Handoff strategies and DSH tool sharing catalog" width="100%" />
      <p align="center"><strong>Handoff &amp; Tool Sharing</strong><br /><sub>Pick automatic, summary, or notes handoff and share DSH tools in one click.</sub></p>
    </td>
  </tr>
</table>

---

## Quick Start

For full functionality, use [DSH `0.2.2-rc.5` or a compatible version](docs/README.md#install).

### 1. Install the Plugin

**Option A: Install in Desktop (recommended)**

In **DeepSeek Harness Desktop**, open **Plugins → Add plugin**, enter `dsh-harness-together`, install and enable it (restart Desktop if prompted).

**Option B: Install with the DSH CLI**

```sh
dsh plugin add dsh-harness-together
# Or target a specific profile (e.g. web):
dsh plugin --profile web add dsh-harness-together
```

### 2. Connect an engine

Go to **Settings → Agent Engine → General → Setup guide → Quick setup** and choose an engine.

- **Already installed?** Select **Detect and refresh** to use your existing setup.
- **Not installed yet?** Follow the guide to install and configure the engine.

### 3. Switch Mid-Conversation
Start any conversation as usual. Whenever you want another engine, open the model picker (or type `/harness`), pick your target agent & model, and send your next message in the **same thread**.

**Manual compaction.** In an idle conversation, choose `/hcompact` from the slash menu and search for a mode, or submit `/hcompact notes` directly. In DSH, `auto` and `summary` run native summarization immediately. `notes` and `minimal` use notes with excerpts and a minimal handoff respectively, without a summary model. The stock `/compact` command is unchanged.

External engines start a fresh thread **on your next message** without deleting the DSH conversation. `auto` prefers recent notes, `summary` asks the previous thread to summarize, `notes` uses notes and excerpts, and `minimal` carries only essential handoff details. Use `/hcompact status` to check a pending request or `/hcompact cancel` to cancel it. For an active Codex thread, `/codex-compact` or `/hcompact native` requests immediate in-place compaction.

**Commands and skills.** Type `/` at the start of a regular conversation. The native DSH menu keeps the **DSH** section at the top, followed by the **Harness** section (`/harness`, `/hcompact`, and the active external engine’s advertised commands) and **Skills**. Type `/usage` to find `/antigravity-usage` if Antigravity advertises it. Claude Code’s `/repo:review` appears as `/claude-repo-review`. Picking an advertised command fills the draft. Send it to run the command on the engine.

In an idle conversation, opening the menu can load workspace commands from Claude Code or an ACP engine before your first message. Discovery sends no prompt to a model. Together does not guess missing commands and omits known terminal-only commands and conflicting names.

**Skills** always keeps host DSH skills. When an external engine reports a skill with the same name, Together filters out the duplicate harness copy and keeps the DSH skill while retaining engine-specific skills. Codex lists skills for the current account and workspace. Selecting one inserts `$skill-name ` into the draft. Add instructions and send when ready. The group is hidden when no skills are available.

---

<a id="extensions"></a>

## 🧩 Curated Extensions

Open **Settings → Agent Engine → Extensions** to explore Together’s curated companion extensions with interactive illustrated guides, **one-click install, enable/disable toggles, updates, and inline settings**. Every extension installs on demand as a standalone bundle without adding overhead to the core runtime.

### 1. Style Plus · [`@harness-together/style-plus`](https://www.npmjs.com/package/@harness-together/style-plus)

A full visual-architecture and desktop-ergonomics suite built for DeepSeek Harness and Together: **Layered / Classic** window frames, **Solid / Frosted glass / Liquid glass** global materials, 7 curated palettes (including the **Together constellation suite** with active-engine ambient refraction), a modular **Bento start-page dashboard** (token heatmaps, cross-engine usage roll-ups, and recent threads), and **left-rail event reminders** (surfacing completed chats and pending prompts while filtering out internal subagents).

<table>
  <tr>
    <td width="34%" valign="top">
      <img src="assets/news-style-plus.png" alt="Style Plus light mode: Layered frame, Bento start-page dashboard, and Together constellation backdrop" width="100%" />
      <p align="center"><strong>Light Mode · Bento Home &amp; Orbits</strong><br /><sub>Token heatmaps, Together telemetry card, and orbital constellation canvas.</sub></p>
    </td>
    <td width="34%" valign="top">
      <img src="assets/ext-style-plus-dark.png" alt="Style Plus dark mode: Liquid glass conversation stage, high-contrast user bubble, and multi-engine picker" width="100%" />
      <p align="center"><strong>Dark Mode · Liquid Glass Stage</strong><br /><sub>O(1) viewport compositing for long chats with crisp user-bubble contrast.</sub></p>
    </td>
    <td width="32%" valign="top">
      <img src="assets/ext-style-plus-overview.png" alt="Style Plus rich overview and inline settings inside Together Extensions" width="100%" />
      <p align="center"><strong>Extensions Hub &amp; Inline Settings</strong><br /><sub>Install in one click and tune every appearance option inline.</sub></p>
    </td>
  </tr>
</table>

### 2. Intelligent UI · [`@harness-together/intelligent-ui`](https://www.npmjs.com/package/@harness-together/intelligent-ui)

<table>
  <tr>
    <td width="46%" valign="top">
      <p>Render <strong>interactive charts, live calculators, SVG diagrams, and simulation controls</strong> right inside assistant replies without configuring an extra model for inline reading:</p>
      <ul>
        <li>Supports inline <strong>SVG, OpenUI, and interactive HTML widgets</strong> with one-click fullscreen inspection.</li>
        <li>Automatically shares drawing instructions, syntax validation, live preview, and artifact tools with external harnesses (Codex, Claude Code, and more) through Together.</li>
        <li>Optional auto-supplement mode generates visual widgets for plain-text answers on demand.</li>
      </ul>
    </td>
    <td width="54%" valign="top" align="center">
      <img src="assets/news-intelligent-ui-en.png" alt="Intelligent UI interactive budget donut chart and live savings slider" width="100%" />
      <p align="center"><sub><strong>Interactive Replies</strong> · Drag sliders inside the answer to recalculate charts in real time</sub></p>
    </td>
  </tr>
</table>

### 3. Side Chat · [`@harness-together/side-chat`](https://www.npmjs.com/package/@harness-together/side-chat)

<table>
  <tr>
    <td width="46%" valign="top">
      <p>Mount an <strong>independent companion thread</strong> linked to your active conversation inside DSH’s official right sidebar — explore details or plan next steps while the main thread runs long tasks:</p>
      <ul>
        <li>Distills main-thread progress automatically into an <strong>AI welcome briefing</strong> with clickable follow-up chips.</li>
        <li>Uses <code>main_session_records</code> to lazily fetch exact main-thread turns on demand instead of copying bulky transcripts.</li>
        <li>Built on native DSH sessions with full support for Together engine switching and multiple side threads.</li>
      </ul>
    </td>
    <td width="54%" valign="top" align="center">
      <img src="assets/news-side-chat.png" alt="Side Chat right-sidebar thread with AI briefing and follow-up suggestion cards" width="84%" />
      <p align="center"><sub><strong>Companion Right-Sidebar Thread</strong> · Brainstorm and inspect risks without interrupting main work</sub></p>
    </td>
  </tr>
</table>

### 4. Goal Plus · [`@harness-together/goal-plus`](https://www.npmjs.com/package/@harness-together/goal-plus)

<table>
  <tr>
    <td width="46%" valign="top">
      <p>An autonomous <strong>Goal Plus mode (<code>/goal-plus</code>)</strong> alongside native <code>/goal</code>, built for long-horizon tasks that wait cleanly on background jobs and verify completion criteria before finishing:</p>
      <ul>
        <li><strong>Background-Job Yielding</strong>: Holds automatically while same-session background jobs are running without consuming continuation rounds.</li>
        <li><strong>Cross-Harness Stop-Condition Verifier</strong>: Pick any DSH model or Together external harness (Codex, Claude Code, ZCode) as an independent hidden judge that checks stop conditions and wakes the main agent with actionable feedback if checks fail.</li>
        <li><strong>Dedicated Composer Dock</strong>: Edit multi-line goals and stop conditions, pause/resume, trigger manual verification, or open verifier logs in one click.</li>
      </ul>
    </td>
    <td width="54%" valign="top" align="center">
      <img src="assets/news-goal-plus.png" alt="Goal Plus composer dock and independent stop-condition verifier overview" width="92%" />
      <p align="center"><sub><strong>Dedicated Goal Dock</strong> · Job-aware yielding + cross-Harness independent verifier</sub></p>
    </td>
  </tr>
</table>

### 5. Smart Titles · [`@harness-together/smart-titles`](https://www.npmjs.com/package/@harness-together/smart-titles)

<table>
  <tr>
    <td width="46%" valign="top">
      <p>Upgrade session title generation to produce a concise title, searchable summary, and monochrome sidebar icon in a <strong>single lightweight auxiliary LLM request</strong>:</p>
      <ul>
        <li><strong>3-in-1 Single Call</strong>: Generates title, searchable description, and a sanitized theme-adaptive <code>24×24</code> monochrome SVG icon (toggleable anytime).</li>
        <li><strong>3-Angle Rename Suggestions</strong>: Opening the rename dialog suggests three distinct candidates (topic, focus, takeaway) with icon previews and one-click apply.</li>
        <li><strong>External Harness Coverage</strong>: Automatically watches projected turns from Codex, Claude Code, ZCode, and other external engines to populate titles and icons.</li>
      </ul>
    </td>
    <td width="54%" valign="top" align="center">
      <img src="assets/ext-smart-titles.png" alt="Smart Titles single-call title, searchable summary, and monochrome SVG sidebar icon overview" width="92%" />
      <p align="center"><sub><strong>Title + Summary + Monochrome Icon in One Call</strong> · Seamless across external Harnesses</sub></p>
    </td>
  </tr>
</table>

### 6. Remote SSH · [`@harness-together/remote-ssh`](https://www.npmjs.com/package/@harness-together/remote-ssh)

<table>
  <tr>
    <td width="46%" valign="top">
      <p>Bring SSH remote servers directly into your DeepSeek Harness workflow so local and remote agents collaborate inside one workspace:</p>
      <ul>
        <li><strong>Unified Host Management</strong>: Automatically reads <code>~/.ssh/config</code> and supports direct IP, key, and password hosts with dedicated host accents and live CPU / Memory / GPU monitoring.</li>
        <li><strong>Full-Auto Directory Sync &amp; Pure-Remote Mode</strong>: Bind local projects for automatic two-way sync or work purely on remote hosts, backed by path-jailed <code>remote_*</code> agent tools for safe remote execution.</li>
        <li><strong>Built-In Remote Terminal &amp; File Tabs</strong>: Open interactive remote shells and browse remote files directly inside DSH without juggling external terminal windows.</li>
      </ul>
    </td>
    <td width="54%" valign="top" align="center">
      <img src="assets/ext-remote-ssh-en.png" alt="Remote SSH extension preview: SSH host management, full-auto directory sync, resource monitor, and remote terminal/file tabs" width="96%" />
      <p align="center"><sub><strong>All-in-One SSH Remote Dev</strong> · Auto sync + Path-jailed tools + Built-in terminal &amp; files</sub></p>
    </td>
  </tr>
</table>

### 7. CC Switch · [`@harness-together/cc-switch`](https://www.npmjs.com/package/@harness-together/cc-switch)

<table>
  <tr>
    <td width="46%" valign="top">
      <p>Powered by the open-source <a href="https://github.com/farion1231/cc-switch"><strong>farion1231/cc-switch</strong></a> core (MIT License), natively integrated into the DeepSeek Harness desktop experience:</p>
      <ul>
        <li><strong>19 AI Coding Tools in One Place</strong>: Manage API providers, model mappings, and local configs across Claude Code, Codex, Gemini CLI, OpenCode, Cursor, and more.</li>
        <li><strong>Live Official Quotas &amp; Failover Routing</strong>: Track real-time account balances and subscription quotas, configure local proxy and failover routing, and sync seamlessly with the Together model catalog.</li>
        <li><strong>Centralized MCP, Skills &amp; Prompts</strong>: Sync MCP servers, reusable skills, and prompt presets across tools in one click instead of editing scattered config files by hand.</li>
      </ul>
    </td>
    <td width="54%" valign="top" align="center">
      <img src="assets/ext-cc-switch-en.png" alt="CC Switch extension preview: manage providers, live quotas, MCP, and routing across 19 AI coding tools" width="96%" />
      <p align="center"><sub><strong>Multi-Tool Provider &amp; Quota Hub</strong> · Powered by <a href="https://github.com/farion1231/cc-switch">farion1231/cc-switch</a></sub></p>
    </td>
  </tr>
</table>

### 8. Message Rewind · [`@harness-together/rewind`](https://www.npmjs.com/package/@harness-together/rewind)

<table>
  <tr>
    <td width="46%" valign="top">
      <p><strong>Rewind and re-edit</strong> any previous user message or pending steer in one click — refine requirements or explore alternative paths without starting a brand-new thread:</p>
      <ul>
        <li><strong>Edit Any Turn or Queued Steer</strong>: Jump back to any sent message to revise and resend, or tweak queued follow-up messages before they run.</li>
        <li><strong>Native Fork &amp; Handoff Aware</strong>: Automatically coordinates with native engine forks or cut-aware handoffs so downstream context stays clean and consistent.</li>
        <li><strong>Works Across Every Engine</strong>: Unified rewind and branch editing across DeepSeek Harness and all external coding agents.</li>
      </ul>
    </td>
    <td width="54%" valign="top" align="center">
      <img src="assets/ext-rewind-en.png" alt="Message Rewind extension preview: rewind and re-edit any sent message or queued steer in one click" width="96%" />
      <p align="center"><sub><strong>One-Click Rewind &amp; Re-Edit</strong> · Rewrite prompts at any turn across every engine</sub></p>
    </td>
  </tr>
</table>

---

## Integration & Responsibility Notice

DSH Together is an independent open-source integration plugin that connects to third-party coding agents through their official CLI, SDK, App Server, or supported ACP interfaces rather than reimplementing them.

This project focuses on cross-harness conversation switching, context sharing, event projection, and a unified DSH interface. Core capabilities — including model calls, authentication, tool execution, and permission enforcement — remain provided and governed by each native harness, preserving its original execution model and user experience wherever possible.

Each third-party service remains subject to its own Terms of Service, acceptable-use policies, subscription plans, and rate or quota limits. Users are responsible for complying with those terms and for their own usage.

DSH Together is an independent community project and is not affiliated with, endorsed by, or officially partnered with any third-party harness or service provider. All product names, logos, and trademarks belong to their respective owners.

---

## Support This Project

<div align="center">
  <a href="https://github.com/shkzhang/dsh-together">
    <img src="assets/star-cta.gif" alt="If DSH Together helps your workflow, give us a Star on GitHub!" width="86%" />
  </a>
</div>

---

## Resources

- 📖 **[Full Usage & Technical Reference](docs/README.md)** — Handoff modes, shared notes, cross-harness team members, AI auto approval, and architecture details
- 🇨🇳 **[简体中文 README](README.md)** · **[完整中文参考](docs/README.zh.md)**
- 📄 Released under the **[MIT License](LICENSE)**
