<div align="center">

<img src="assets/together-color.svg" width="84" height="84" alt="DSH Together" />

# DSH Together

### **换引擎，不换对话 · 在一个界面里调度所有编程智能体**

把 **DeepSeek Harness、Codex、Claude Code、ZCode、GitHub Copilot、OpenCode、Antigravity、Cursor、Grok CLI** 聚合到同一条对话里，共享生态、无缝接力、统一审批、组队协作。

<p>
  <strong>简体中文</strong> ·
  <a href="README.en.md">English</a> ·
  <a href="https://shkzhang.github.io/dsh-together/">项目官网</a> ·
  <a href="docs/README.zh.md">完整文档</a>
</p>

<p>
  <a href="https://www.npmjs.com/package/dsh-harness-together"><img src="https://img.shields.io/npm/v/dsh-harness-together?style=flat-square&color=6366f1&label=npm" alt="npm version" /></a>
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-Plugin-6366f1?style=flat-square" alt="DeepSeek Harness 插件" />
  <img src="https://img.shields.io/badge/Native%20Agents-9%20Engines-10b981?style=flat-square" alt="9 大原生智能体引擎" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="MIT 许可" /></a>
</p>

<br />

<img src="assets/working-harnesses.gif" alt="9 大原生引擎专属工作动效轮播展示（跳动、旋转、呼吸）" width="92%" />

<br />
<br />

<img src="assets/demo-handoff.gif" alt="DSH Together 实录演示：在 DeepSeek Harness Desktop 同一条对话中切换引擎接力协作" width="100%" />

</div>

<br />

## 核心特色

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🌐 一处调度所有智能体，共享 DSH 生态</h3>
      <p>在熟悉的 DeepSeek Harness 桌面端统一驾驭 <strong>9 大原生编程智能体</strong>。一键把 DSH 的插件、工具与技能共享给外部引擎，同时 100% 保留各家原生运行时、账号订阅、Hooks 与 MCP。</p>
    </td>
    <td width="50%" valign="top">
      <h3>🔗 多智能体无缝接力，上下文不断线</h3>
      <p>同一条对话随时换引擎——<strong>DeepSeek 定方案 → Codex 改代码跑测试 → Claude Code 做审查</strong>。智能交接摘要与跨引擎共享笔记自动接棒，每条回复独立保留引擎与模型徽标。</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🛡️ 统一权限边界与 AI 自动审批</h3>
      <p>一套安全策略管住全部引擎：高风险操作集中审批把关，常规读写、构建与测试由 AI 审查员自动放行，彻底告别不同终端里反复弹出的确认框。</p>
    </td>
    <td width="50%" valign="top">
      <h3>👥 跨引擎智能体团队协作</h3>
      <p>把不同引擎的最强模型配置成可复用职务（如 Codex 代码审稿、Claude 架构设计、DeepSeek 极速检索），主代理可跨 Harness 委派任务、多引擎协同推进。</p>
    </td>
  </tr>
</table>

<br />

## 支持的 9 大原生引擎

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

## 界面亮点聚焦

### 1. 9 引擎统一选择器、侧边模型信息卡与悬停套餐额度
点开输入框右下角的统一选择器（或输入 `/harness`），即可在一处切换 9 大引擎、模型与思考深度；悬停任意模型自动弹出**侧边模型信息卡**（支持**综合 / 编程 / Agent / 文本**四类榜单排名与当前引擎内相对成本对比），移至底部额度环还能查看多窗口剩余百分比与精确重置日期。

<p align="center">
  <img src="assets/demo-picker-tour.gif" alt="9 大原生引擎与侧边模型能力/相对成本信息卡巡礼演示" width="96%" />
</p>

<table>
  <tr>
    <td width="58%" valign="top">
      <img src="assets/focus-model-picker.png" alt="聚焦展示：GPT-6.2-Sol 侧边模型信息卡与 9 引擎统一选择器" width="100%" />
      <p align="center"><strong>9 引擎选择器与侧边模型信息卡</strong><br /><sub>同屏查看上下文窗口、四维能力榜单排名、相对成本与思考深度。</sub></p>
    </td>
    <td width="42%" valign="top">
      <img src="assets/focus-picker-quota.png" alt="聚焦展示：底部套餐额度环与悬停多窗口重置时间浮层" width="100%" />
      <p align="center"><strong>实时套餐额度与悬停重置明细</strong><br /><sub>悬停查看 5h / 7d 多池剩余额度进度条与精确重置日期。</sub></p>
    </td>
  </tr>
</table>

### 2. 同一条对话里的多引擎接力
Codex 完成源码修改并跑通 `npm test`，紧接着切回 DSH 在原对话无缝承接上下文、总结改动并更新文档——改动卡片、工具轨迹与各引擎徽标清晰留在同一时间线。

<p align="center">
  <img src="assets/focus-handoff-relay.png" alt="聚焦展示：Codex 改动文件卡片与 DSH 无缝接力总结" width="80%" />
</p>

### 3. AI 自动审批：风险评估透明、常规操作秒放行
内置 AI 审批审查员结合上下文判断工具调用影响：低风险命令自动批准并写明判断理由，高风险操作集中拦截提示。

<p align="center">
  <img src="assets/focus-auto-approve.png" alt="聚焦展示：AI 自动审批风险评估与批准理由" width="86%" />
</p>

### 4. 跨引擎智能体团队编排 & 外部子代理树兼容映射
既可以把 Claude Code、DSH、Codex 配置成可复用的跨引擎团队职务按需委派，也能自动将外部 Harness 原生派生的子代理与后台监控任务直接映射进 DSH 的任务管理树与后台任务栏。

<table>
  <tr>
    <td width="54%" valign="top">
      <img src="assets/focus-team-members.png" alt="聚焦展示：跨引擎智能体团队成员配置" width="100%" />
      <p align="center"><strong>跨引擎预设团队成员</strong><br /><sub>自由组合 Claude Code、DSH、Codex 专家职务、权限与并发上限。</sub></p>
    </td>
    <td width="46%" valign="top">
      <img src="assets/focus-subagent-tree.png" alt="聚焦展示：各 Harness 的原生子代理兼容映射显示为 DSH 任务管理树与后台任务" width="100%" />
      <p align="center"><strong>外部子代理映射为 DSH 任务树</strong><br /><sub>实时可视化追踪外部引擎子代理调用拓扑与后台任务耗时。</sub></p>
    </td>
  </tr>
</table>

### 5. 原生外观动效、引擎排序与 DSH 工具共享

<table>
  <tr>
    <td width="34%" valign="top">
      <img src="assets/focus-appearance.png" alt="聚焦展示：额度样式、选择器布局与工作中 Logo 动效定制" width="100%" />
      <p align="center"><strong>外观、图表与工作动效</strong><br /><sub>自定义额度环/进度条、模型卡样式与跳动/旋转/呼吸动效。</sub></p>
    </td>
    <td width="33%" valign="top">
      <img src="assets/focus-settings-engines.png" alt="聚焦展示：9 引擎启停与拖拽排序设置" width="100%" />
      <p align="center"><strong>引擎管理与拖拽排序</strong><br /><sub>一键启停 9 大引擎，拖拽调整展示顺序。</sub></p>
    </td>
    <td width="33%" valign="top">
      <img src="assets/focus-handoff-tools.png" alt="聚焦展示：交接策略与 DSH 工具共享目录" width="100%" />
      <p align="center"><strong>交接策略与工具共享</strong><br /><sub>支持自动/摘要/共享笔记交接，按需向外部引擎开放 DSH 工具。</sub></p>
    </td>
  </tr>
</table>

---

## 极简上手

完整功能要求 DSH `0.2.2-rc.5` 或兼容版本。Tools 服务可选；旧 Tools 缺少准入 API 时，普通外部对话仍可继续，但不开放注册表工具。详见[版本兼容说明](docs/README.zh.md#install)。

### 第一步：安装插件

**方式一：DSH 命令行一键安装（推荐）**

```sh
dsh plugin add dsh-harness-together
# 如需指定 Profile（例如 web）：
dsh plugin --profile web add dsh-harness-together
```

**方式二：桌面端图形界面安装**

打开 **DeepSeek Harness Desktop → 插件 → 添加插件**，输入包名 `dsh-harness-together` 安装并启用（如提示重启，重新打开 Desktop 即可）。

### 第二步：准备你想用的引擎（二选一）

- **✅ 如果你已经在用 Codex、Claude Code、Cursor、OpenCode、Copilot、Antigravity、Grok 或 ZCode：**
  只需要确保安装并登录对应的 **CLI** 即可（即使平时只用 Cursor、Antigravity 等 IDE，也需安装对应的官方 CLI；仅 ZCode 直接复用桌面应用）。DSH Together 会自动发现并直接沿用你现有的登录与配置。
- **🚀 如果你还没有配置过第三方 Harness：**
  可以参考各引擎的官方文档完成安装登录，或者直接使用高星开源工具 **[CC-Switch](https://github.com/farion1231/cc-switch)**（[ccswitch.io](https://ccswitch.io)）——一键切换 API 供应商，统一管理 Claude Code、Codex、OpenCode、DeepSeek Harness 等工具的 MCP、Skills 与提示词，不用手改 JSON / TOML / YAML 配置文件。

### 第三步：在对话中随时切换
像平时一样发起对话，想换引擎时点开右下角模型选择器（或输入 `/harness`），选好目标引擎与模型，在**同一条对话**里发送下一条消息即可接力。

---

## 集成方式与责任说明

DSH Together 是一个独立的开源 Harness 集成插件，通过第三方 Harness 提供的 CLI、SDK、App Server 或受支持的 ACP 等接口接入其原生运行时，而非重新实现第三方 Harness。

本项目主要负责跨 Harness 会话切换、上下文共享、事件适配及 DSH 统一交互界面。模型调用、身份验证、工具执行及权限审批等核心能力仍由对应的原生 Harness 提供和管理，并尽可能保留其原有执行机制与使用体验。

各第三方服务仍受其自身的服务条款、使用政策、订阅计划及额度限制约束。用户应遵守相关规定，并对自身使用行为负责。

本项目为独立社区项目，与所涉及的第三方 Harness 及服务提供商不存在官方隶属、合作或背书关系。相关产品名称及商标归其各自权利人所有。

---

## 支持与反馈

<div align="center">
  <a href="https://github.com/shkzhang/dsh-together">
    <img src="assets/star-cta.gif" alt="喜欢 DSH Together？点个 Star 支持一下！" width="86%" />
  </a>
</div>

---

## 更多资源

- 📖 **[完整使用与技术参考](docs/README.zh.md)** — 交接策略、共享笔记、跨引擎团队角色、AI 自动审批与架构说明
- 🌍 **[English README](README.en.md)** · **[Full English Reference](docs/README.md)**
- 📄 基于 **[MIT License](LICENSE)** 开源
