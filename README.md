<div align="center">

<img src="assets/together-color.svg" width="80" height="80" alt="DSH Together" />

# DSH Together

**Switch agents. Keep the conversation.**

Bring **Claude Code, Codex, ZCode, GitHub Copilot, OpenCode, Antigravity, Cursor, Grok CLI**, and **DeepSeek Harness** together in one unified thread.

<p>
  <a href="README.md"><strong>English</strong></a> ·
  <a href="README.zh.md">简体中文</a>
</p>

<p>
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-Plugin-5b6cff?style=flat-square" alt="DeepSeek Harness Plugin" />
  <img src="https://img.shields.io/badge/Native%20Agents-9-10b981?style=flat-square" alt="9 Native Agents" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="MIT License" /></a>
  <a href="docs/README.md"><img src="https://img.shields.io/badge/Docs-Full%20Reference-6366f1?style=flat-square" alt="Full Reference" /></a>
</p>

<br />

<img src="assets/demo-handoff.gif" alt="DSH Together live demo — switching engines mid-conversation in DeepSeek Harness Desktop" width="100%" />

</div>

<br />

## Supported Native Agents

Use the right coding agent for every step — plan with DeepSeek, implement with Codex, review with Claude Code — all inside the same conversation.

<div align="center">
<table>
  <tr>
    <td align="center" width="105"><img src="assets/icons/dsh.svg" width="42" height="42" alt="DSH" /><br /><sub><strong>DSH</strong></sub></td>
    <td align="center" width="105"><img src="assets/icons/codex.svg" width="42" height="42" alt="Codex" /><br /><sub><strong>Codex</strong></sub></td>
    <td align="center" width="105"><img src="assets/icons/claude-color.svg" width="42" height="42" alt="Claude Code" /><br /><sub><strong>Claude Code</strong></sub></td>
    <td align="center" width="105"><img src="assets/icons/zcode.svg" width="42" height="42" alt="ZCode" /><br /><sub><strong>ZCode</strong></sub></td>
    <td align="center" width="105"><img src="assets/icons/copilot.svg" width="42" height="42" alt="GitHub Copilot" /><br /><sub><strong>Copilot</strong></sub></td>
  </tr>
  <tr>
    <td align="center" width="105"><img src="assets/icons/opencode.svg" width="42" height="42" alt="OpenCode" /><br /><sub><strong>OpenCode</strong></sub></td>
    <td align="center" width="105"><img src="assets/icons/antigravity.svg" width="42" height="42" alt="Antigravity" /><br /><sub><strong>Antigravity</strong></sub></td>
    <td align="center" width="105"><img src="assets/icons/cursor.svg" width="42" height="42" alt="Cursor" /><br /><sub><strong>Cursor</strong></sub></td>
    <td align="center" width="105"><img src="assets/icons/grok.svg" width="42" height="42" alt="Grok CLI" /><br /><sub><strong>Grok CLI</strong></sub></td>
    <td align="center" width="105"><sub><strong>One Thread</strong><br />9 Native Runtimes</sub></td>
  </tr>
</table>
</div>

---

## Why DSH Together?

- **Switch mid-conversation, never lose context** — Change engines or models anytime from the composer picker or `/harness`. Every turn stays on one clean timeline with its own engine & model badge.
- **Keep every agent's native superpowers** — Each agent runs on its own native runtime, session resume, subscription, tools, skills, hooks, and MCP servers. Nothing is stripped down to a generic API wrapper.
- **Smart context handoff & shared notes** — Automatic handoff briefs plus shared session and project notes carry goals, decisions, and progress smoothly from one agent to the next.
- **Share DSH tools & unify approvals** — Expose your DSH tools to external agents with a toggle, and manage permissions and AI-assisted auto approval from a single place.
- **Cross-harness team collaboration** — Define reusable specialist roles (such as a Codex reviewer, Claude architect, or DeepSeek fast researcher) that your lead agent can delegate to across engines.
- **Unified visibility in one desktop UI** — Track reasoning effort, live engine status, working animations, and plan quotas side by side inside DeepSeek Harness Desktop.

---

## Visual Tour

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="assets/model-picker.png" alt="Unified 9-engine model picker in DSH Desktop" width="100%" />
      <p align="center"><strong>9-Engine Model Picker</strong><br /><sub>Pick any agent, model, and reasoning effort right above the composer.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="assets/handoff-thread.png" alt="Codex and DSH collaborating in one conversation thread" width="100%" />
      <p align="center"><strong>Seamless Multi-Agent Handoff</strong><br /><sub>Codex writes code & runs tests; DSH picks up the exact same thread to summarize and update docs.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="assets/engine-settings.png" alt="Engine management and drag-to-reorder settings" width="100%" />
      <p align="center"><strong>Visual Engine Management</strong><br /><sub>Enable, disable, and drag to reorder engines, customize picker layouts and animations.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="assets/handoff-tools.png" alt="Flexible handoff strategies and DSH tool sharing catalog" width="100%" />
      <p align="center"><strong>Flexible Handoff & Tool Sharing</strong><br /><sub>Choose automatic, summary, or notes-based handoff and share DSH tools with one click.</sub></p>
    </td>
  </tr>
</table>

---

## Quick Start

### 1. Install the Plugin

In **DeepSeek Harness Desktop**, open **Plugins → Add plugin**, select the `dsh-together-*.tgz` package, and enable it (restart Desktop if prompted).

### 2. Connect the Agents You Want

- **Already using Codex, Claude Code, Cursor, OpenCode, Copilot, ZCode, Antigravity, or Grok?**
  You're ready to go — just make sure the corresponding CLI (or desktop app) is installed and signed in. DSH Together automatically discovers it and reuses your existing login and settings.
- **New to third-party harnesses?**
  Follow each agent's official quickstart, or use **[CC-Switch](https://github.com/farion1231/cc-switch)** ([ccswitch.io](https://ccswitch.io)) to configure API providers, MCP, Skills, and Prompts for Claude Code, Codex, OpenCode, DeepSeek Harness, and more in one click — no hand-editing config files required.

### 3. Switch Agents in Any Conversation

Start a conversation in DSH, then pick another agent from the composer's model picker (or run `/harness`) to hand off the next turn in the **same thread**.

---

## Documentation & License

- **[Full Usage & Technical Reference](docs/README.md)** — Configuration options, handoff modes, shared notes, cross-harness team members, auto approval, and architecture details.
- **[中文文档](README.zh.md)** · **[完整中文参考](docs/README.zh.md)**
- Licensed under the [MIT License](LICENSE).
