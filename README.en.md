<div align="center">

<img src="assets/together-color.svg" width="84" height="84" alt="DSH Together" />

# DSH Together

### **Switch agents. Keep the conversation. Orchestrate every coding agent in one place.**

Unite **DeepSeek Harness, Codex, Claude Code, ZCode, GitHub Copilot, OpenCode, Antigravity, Cursor, and Grok CLI** inside a single conversation — shared ecosystem, seamless handoff, unified approvals, and cross-engine teamwork.

<p>
  <a href="README.md">简体中文</a> ·
  <strong>English</strong> ·
  <a href="https://shkzhang.github.io/dsh-together/en.html">Website</a> ·
  <a href="docs/README.md">Full Docs</a>
</p>

<p>
  <a href="https://www.npmjs.com/package/dsh-harness-together"><img src="https://img.shields.io/npm/v/dsh-harness-together?style=flat-square&color=6366f1&label=npm" alt="npm version" /></a>
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-Plugin-6366f1?style=flat-square" alt="DeepSeek Harness Plugin" />
  <img src="https://img.shields.io/badge/Native%20Agents-9%20Engines-10b981?style=flat-square" alt="9 Native Agents" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="MIT License" /></a>
</p>

<br />

<img src="assets/working-harnesses.gif" alt="Live working indicator animations across all 9 native harnesses" width="92%" />

<br />
<br />

<img src="assets/demo-handoff.gif" alt="DSH Together live demo — switching engines mid-conversation in DeepSeek Harness Desktop" width="100%" />

</div>

<br />

## Highlights

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🌐 Orchestrate Every Agent, Share the DSH Ecosystem</h3>
      <p>Drive <strong>9 native coding agents</strong> from one DeepSeek Harness Desktop surface. Share DSH plugins, tools, and skills with external agents in one click while keeping each agent's native runtime, subscription, hooks, and MCP intact.</p>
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

## 9 Supported Native Agents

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
  </tr>
</table>
</div>

---

## Visual Spotlight

### 1. Unified 9-Engine Picker & Live Plan Quotas
Open the picker above the composer (or run `/harness`) to switch engines, models, and reasoning effort — with live sector or progress-bar plan quotas built right in.

<table>
  <tr>
    <td width="56%" valign="top">
      <img src="assets/focus-model-picker.png" alt="Spotlight: Unified 9-engine model picker with Codex models" width="100%" />
      <p align="center"><strong>9-Engine Model Picker</strong><br /><sub>Switch engines, models, and reasoning effort without leaving your thread.</sub></p>
    </td>
    <td width="44%" valign="top">
      <img src="assets/focus-picker-quota.png" alt="Spotlight: Cursor models with live sector plan quotas" width="100%" />
      <p align="center"><strong>Live Plan Quota Rings</strong><br /><sub>Check Included, Auto, and API quotas right inside the picker footer.</sub></p>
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

### 4. Cross-Harness Team Roles & Native Appearance Customization

<table>
  <tr>
    <td width="48%" valign="top">
      <img src="assets/focus-team-members.png" alt="Spotlight: Cross-harness team member configuration" width="100%" />
      <p align="center"><strong>Cross-Harness Team Roles</strong><br /><sub>Combine Claude Code, DSH, and Codex specialists with custom permissions &amp; concurrency.</sub></p>
    </td>
    <td width="52%" valign="top">
      <img src="assets/focus-appearance.png" alt="Spotlight: Quota styles, picker layouts, and working logo animations" width="100%" />
      <p align="center"><strong>Native Look &amp; Working Animations</strong><br /><sub>Choose sector/bar quotas, picker layouts, and Bounce/Spin/Breathe animations.</sub></p>
    </td>
  </tr>
</table>

### 5. Visual Engine Management, Handoff & Tool Sharing

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="assets/focus-settings-engines.png" alt="Spotlight: Engine management and drag-to-reorder settings" width="100%" />
      <p align="center"><strong>Visual Engine Management</strong><br /><sub>Toggle &amp; drag to reorder all 9 engines with one click.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="assets/focus-handoff-tools.png" alt="Spotlight: Handoff strategies and DSH tool sharing catalog" width="100%" />
      <p align="center"><strong>Smart Handoff &amp; Tool Sharing</strong><br /><sub>Pick automatic, summary, or notes-based handoff and share DSH tools with one click.</sub></p>
    </td>
  </tr>
</table>

---

## Quick Start

### 1. Install the Plugin

**Option A: Install via DSH CLI (Recommended)**

```sh
dsh plugin add dsh-harness-together
# Or target a specific profile (e.g. web):
dsh plugin --profile web add dsh-harness-together
```

**Option B: Install in Desktop UI**

In **DeepSeek Harness Desktop**, open **Plugins → Add plugin**, enter `dsh-harness-together`, install and enable it (restart Desktop if prompted).

### 2. Connect Your Agents (Pick One Path)

- **✅ Already using Codex, Claude Code, Cursor, OpenCode, Copilot, Antigravity, Grok, or ZCode?**
  Just make sure the corresponding **CLI** is installed and signed in (even if you normally use an IDE like Cursor or Antigravity, install its official CLI; only ZCode uses its desktop app directly). DSH Together automatically discovers it and reuses your existing login and settings.
- **🚀 Haven't set up third-party harnesses yet?**
  Follow each agent's official quickstart, or use **[CC-Switch](https://github.com/farion1231/cc-switch)** ([ccswitch.io](https://ccswitch.io)) — the open-source desktop configurator for Claude Code, Codex, OpenCode, DeepSeek Harness, and more — to configure API providers, MCP, Skills, and Prompts in one click without hand-editing config files.

### 3. Switch Mid-Conversation
Start any conversation as usual. Whenever you want another engine, open the model picker (or type `/harness`), pick your target agent & model, and send your next message in the **same thread**.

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
