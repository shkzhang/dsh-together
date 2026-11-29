<div align="center">

<img src="assets/together-color.svg" width="80" height="80" alt="DSH Together" />

# DSH Together

**换引擎，不换对话。**

把 **Claude Code、Codex、ZCode、GitHub Copilot、OpenCode、Antigravity、Cursor、Grok CLI** 与 **DeepSeek Harness** 聚合到同一条对话里，随时无缝接力。

<p>
  <a href="README.md">English</a> ·
  <a href="README.zh.md"><strong>简体中文</strong></a>
</p>

<p>
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-插件-5b6cff?style=flat-square" alt="DeepSeek Harness 插件" />
  <img src="https://img.shields.io/badge/原生智能体引擎-9%20个-10b981?style=flat-square" alt="支持 9 个原生智能体引擎" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="MIT 许可" /></a>
  <a href="docs/README.zh.md"><img src="https://img.shields.io/badge/文档-完整参考-6366f1?style=flat-square" alt="完整参考文档" /></a>
</p>

<br />

<img src="assets/demo-handoff.gif" alt="DSH Together 实录演示：在 DeepSeek Harness Desktop 同一条对话中切换引擎接力协作" width="100%" />

</div>

<br />

## 支持的原生引擎

让每个引擎做它最擅长的事——用 DeepSeek 做方案、让 Codex 写代码跑测试、交给 Claude Code 做审查，全程留在同一条时间线里。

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
    <td align="center" width="105"><sub><strong>同一条对话</strong><br />9 大原生运行时</sub></td>
  </tr>
</table>
</div>

---

## 核心亮点

- **随时换引擎，上下文不断线** — 在输入框的模型选择器里点一下，或输入 `/harness`，就能在对话中途切换引擎与模型。每一轮回复保留各自的引擎和模型徽标，整条对话清晰可追溯。
- **完整保留各家原生能力** — 直接驱动各引擎原生运行时与原生会话续接，完整保留你原本的账号订阅、工具链、Skills、Hooks 与 MCP 配置，不是简陋的套壳转发。
- **智能交接与跨引擎共享笔记** — 切换引擎时自动传递交接上下文，并支持对话笔记与项目笔记跨引擎共享，让目标、决策与进度无缝衔接。
- **一键共享 DSH 工具与统一审批** — 将 DSH 生态里的工具按需开放给外部引擎，并在同一界面中统一管理权限策略与 AI 自动审批。
- **跨 Harness 团队协作** — 自由配置可复用的专家角色（如 Codex 代码审查、Claude 架构设计、DeepSeek 极速调研），主代理可跨引擎自动委派协作。
- **统一的桌面交互体验** — 思考强度调节、引擎拖拽排序、工作中 Logo 动效、套餐额度视图全部原生融入 DeepSeek Harness Desktop。

---

## 效果一览

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="assets/model-picker.png" alt="DeepSeek Harness Desktop 中的 9 引擎统一模型选择器" width="100%" />
      <p align="center"><strong>9 引擎统一模型选择器</strong><br /><sub>在输入框上方直接切换引擎、模型与思考强度。</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="assets/handoff-thread.png" alt="Codex 与 DSH 在同一条对话中无缝接力" width="100%" />
      <p align="center"><strong>同一对话多引擎接力</strong><br /><sub>Codex 改完代码并跑通测试，DSH 在原对话无缝接力总结并更新文档。</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="assets/engine-settings.png" alt="可视化的引擎管理与排序设置" width="100%" />
      <p align="center"><strong>可视化引擎管理</strong><br /><sub>一键启停与拖拽排序 9 大引擎，自定义选择器布局与工作动效。</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="assets/handoff-tools.png" alt="灵活的交接策略与 DSH 工具共享目录" width="100%" />
      <p align="center"><strong>灵活交接与工具共享</strong><br /><sub>支持自动/摘要/共享笔记多种交接模式，一键共享 DSH 工具目录。</sub></p>
    </td>
  </tr>
</table>

---

## 极简上手

### 1. 安装插件

打开 **DeepSeek Harness Desktop**，进入 **插件 → 添加插件**，选择构建好的 `dsh-together-*.tgz` 包并启用（如提示重启，重新打开 Desktop 即可）。

### 2. 准备你想用的引擎

- **如果你本来就在用 Codex、Claude Code、Cursor、OpenCode、Copilot、ZCode、Antigravity 或 Grok：**
  几乎无需额外配置——只要确保对应的 CLI（或桌面端）已安装并完成登录，DSH Together 会自动发现并直接复用你现有的登录与配置。
- **如果你还没有配置过这些第三方 Harness：**
  可以按各引擎的官方指南完成安装登录，或者直接使用开源神器 **[CC-Switch](https://github.com/farion1231/cc-switch)**（[ccswitch.io](https://ccswitch.io)）——一键切换 API 供应商，统一管理 Claude Code、Codex、OpenCode、DeepSeek Harness 等工具的 MCP、Skills 与提示词，不用手改 JSON / TOML / YAML 配置文件。

### 3. 在对话里随时切换

像平时一样发起对话，需要换引擎时，直接点开输入框右下角的模型选择器（或使用 `/harness`），选好目标引擎和模型，在**同一条对话**里发下一条消息即可。

---

## 文档与许可

- **[完整使用与技术参考](docs/README.zh.md)** — 进阶配置、交接策略、共享笔记、跨引擎团队成员、自动审批与底层架构说明。
- **[English README](README.md)** · **[Full English Reference](docs/README.md)**
- 基于 [MIT License](LICENSE) 开源。
