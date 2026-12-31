<div align="center">

<img src="assets/together-color.svg" width="84" height="84" alt="DSH Together" />

# DSH Together

### **换引擎，不换对话 · 在一个界面里调度所有编程智能体**

把 **DeepSeek Harness、Codex、Claude Code、ZCode、GitHub Copilot、OpenCode、Antigravity、Cursor、Grok CLI、Kimi Code** 聚合到同一条对话里，共享生态、无缝接力、统一审批、组队协作。

<p>
  <strong>简体中文</strong> ·
  <a href="README.en.md">English</a> ·
  <a href="#news">最新动态</a> ·
  <a href="#extensions">扩展功能</a> ·
  <a href="https://shkzhang.github.io/dsh-together/">项目官网</a> ·
  <a href="docs/README.zh.md">完整文档</a> ·
  <a href="https://github.com/shkzhang/dsh-together/issues/new/choose">反馈与求助</a>
</p>

<p>
  <a href="https://www.npmjs.com/package/dsh-harness-together"><img src="https://img.shields.io/npm/v/dsh-harness-together?style=flat-square&color=6366f1&label=npm" alt="npm version" /></a>
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-Plugin-6366f1?style=flat-square" alt="DeepSeek Harness 插件" />
  <img src="https://img.shields.io/badge/Native%20Agents-10%20Engines-10b981?style=flat-square" alt="10 大原生智能体引擎" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="MIT 许可" /></a>
</p>

<br />

<img src="assets/working-harnesses.gif" alt="原生引擎专属工作动效轮播展示（跳动、旋转、呼吸）" width="92%" />

<br />
<br />

<img src="assets/demo-handoff.gif" alt="DSH Together 实录演示：在 DeepSeek Harness Desktop 同一条对话中切换引擎接力协作" width="100%" />

</div>

<br />

<a id="news"></a>

## 📢 最新动态

<table>
  <tr>
    <td width="64%" valign="top">
      <details open>
        <summary><strong>2026-12-31 · <a href="https://github.com/shkzhang/dsh-together/releases/tag/v0.1.29"><code>v0.1.29</code></a> · 套件自动更新提醒、跨工作区独立会话、思考自动摘要与「远程主机」「CC Switch」正式上线</strong></summary>
        <ul>
          <li><strong>套件自动更新与扩展中心焕新</strong>：自动检测主插件及已安装扩展的稳定更新，新增统一置顶更新弹窗、扩展角标提醒与紧凑图标操作区，随时掌握全套插件升级状态。</li>
          <li><strong>对话内跨工作区发起独立会话</strong>：外部智能体支持经用户确认后在当前或指定工作区新建独立会话并派发任务，轻松并行推进跨项目工作。</li>
          <li><strong>思考过程自动摘要与能力检索升级</strong>：为长思考过程提炼一目了然的阶段摘要，新增按需工具发现与技能附带资源读取，外部引擎也能高效驾驭海量插件工具。</li>
          <li><strong>「远程主机」与「CC Switch」正式入驻扩展中心</strong>：全新上线<strong>远程主机（Remote SSH <code>v0.4.7</code>）</strong>，支持 SSH 远程开发、全自动目录同步、资源监控与远程终端/文件标签页；内核基于开源项目 <a href="https://github.com/farion1231/cc-switch">CC Switch</a>（MIT）的 <strong>CC Switch（<code>v0.4.7</code>）</strong> 正式毕业为官方扩展，一站管理 19 个 AI 编程工具的供应商、额度与 MCP 配置。</li>
        </ul>
      </details>
      <hr />
      <details open>
        <summary><strong>2026-12-28 · <a href="https://github.com/shkzhang/dsh-together/releases/tag/v0.1.28"><code>v0.1.28</code></a> · 全面适配 DSH 0.4.0，推出按插件共享提示词与工具、工具自动摘要及费用控制</strong></summary>
        <ul>
          <li><strong>按 DSH 插件共享提示词与工具</strong>：整合提示词与工具配置，支持以 DSH 插件为单位一键共享整套能力，外部引擎直接复用 DSH 插件生态；扩展中心同步升级为图标与简介卡片，支持一键协同更新配套扩展。</li>
          <li><strong>工具自动附加执行摘要</strong>：为工具调用自动生成简洁可读的执行描述，支持多供应商模型翻译，长任务进度一眼看懂。</li>
          <li><strong>费用控制与原生对话分叉</strong>：新增费用控制面板与缓存倒计时洞察；在任意位置分叉或编辑消息时，支持原生分叉的引擎无缝延续，其余引擎自动通过切点笔记与日志完成交接。</li>
          <li><strong>配套扩展同步升级</strong>：全套扩展完成 DSH 0.4.0 正式版适配，<strong>外观风格（Style Plus <code>v0.20.5</code>）</strong>新增起始页宽屏自适应与自由拖拽列宽记忆，<strong>时空回溯（Rewind）</strong>正式入驻扩展中心。</li>
        </ul>
      </details>
      <hr />
      <details>
        <summary><strong>2026-12-24 · <a href="https://github.com/shkzhang/dsh-together/releases/tag/v0.1.26"><code>v0.1.26</code></a> · 修复 Windows 下 <code>dsh_job_run</code> 后台作业适配</strong></summary>
        <ul>
          <li><strong>Windows 后台作业自动路由 <code>pwsh</code></strong>：<code>dsh_job_run</code> 改为按当前平台及 DSH 工具注册表动态解析底层 Shell 工具（Windows 优先 <code>pwsh</code>、Unix 优先 <code>bash</code> 并支持互相回退），修复 Windows 上硬编码 <code>bash</code> 导致报错 <code>unknown tool "bash"</code> 的问题。</li>
          <li><strong>Windows PowerShell 命令提示</strong>：在 Windows 下自动将 <code>dsh_job_run</code> 的 MCP 参数描述切换为 PowerShell 命令提示，避免外部引擎传入仅 Bash 可用的语法。</li>
        </ul>
      </details>
      <hr />
      <details>
        <summary><strong>2026-12-24 · <a href="https://github.com/shkzhang/dsh-together/releases/tag/v0.1.25"><code>v0.1.25</code></a> · 共享工具与搜索稳定性升级，适配 DSH 0.4.0 预览版</strong></summary>
        <ul>
          <li><strong>共享工具与后台任务稳定性</strong>：修复 Steering 误中断运行中工具及孤儿工具卡死「运行态」的问题，完善后台任务（<code>dsh_job_run</code>）异步唤醒链路，并精简 MCP 命名空间为 <code>dsh</code>。</li>
          <li><strong>高性能本地会话搜索</strong>：内置流式 SQLite FTS5 磁盘索引接管 <code>dsh_session_query(search)</code>，支持当前工作区与跨工作区快速检索，规避大历史会话库全库扫描导致的超时与 OOM 闪退。</li>
          <li><strong>DSH 0.4.0 预览版兼容与 Codex 分叉修复</strong>：支持 DSH <code>0.4.0-*</code> 预览版与新版压缩契约；感谢 <a href="https://github.com/dayisi">@dayisi</a> 修复 DSH 分叉对话时 Codex 独立线程切点问题（<a href="https://github.com/shkzhang/dsh-together/pull/17">PR #17</a>）。</li>
        </ul>
      </details>
      <hr />
      <details>
        <summary><strong>2026-12-23 · <a href="https://github.com/shkzhang/dsh-together/releases/tag/v0.1.24"><code>v0.1.24</code></a> · 扩展功能上新「外观风格（Style Plus）」</strong></summary>
        <p>在<strong>设置 → 智能体引擎 → 扩展功能</strong>中即可一键安装并启用<a href="https://www.npmjs.com/package/@harness-together/style-plus"><strong>外观风格（Style Plus）</strong></a>，全方位升级 DSH 与 Together 的视觉层次和桌面交互体验：</p>
        <ul>
          <li><strong>悬浮层级与三档全局材质</strong>：支持<strong>悬浮层级 / 经典平铺</strong>双架构，一键切换<strong>经典实底 / 磨砂玻璃 / 液态玻璃</strong>，并增强浅色与深色模式下的用户消息气泡层次对比度。</li>
          <li><strong>Together 星轨专属联动</strong>：检测到 Together 时自动激活星辉配色、动态星轨画布与跨引擎环境色光晕联动。</li>
          <li><strong>Bento 起始页与左下角事件提醒</strong>：模块化起始页汇聚 30 天 Token 热力图、多引擎用量与近期工作；左下角事件提醒器自动过滤内部子代理噪音，并支持在扩展页内原位调整全部设置。</li>
        </ul>
      </details>
      <hr />
      <details>
        <summary><strong>2026-12-18 · <a href="https://github.com/shkzhang/dsh-together/releases/tag/v0.1.20"><code>v0.1.20</code></a> · 接入 Kimi Code，模型信息更丰富</strong></summary>
        <p>现在可以在同一条对话里切换到 <strong>Kimi Code</strong> 继续工作。选模型时，还能查看上下文长度、支持的输入类型和可选的思考强度。</p>
        <p>手动修改引擎路径后，点击「检测并刷新」即可使用新路径，无需重启。</p>
      </details>
      <hr />
      <details>
        <summary><strong>2026-12-18 · <a href="https://github.com/shkzhang/dsh-together/releases/tag/v0.1.19"><code>v0.1.19</code></a> · 新增「智能界面」与「快速接入」</strong></summary>
        <p>在<strong>设置 → 智能体引擎 → 扩展功能</strong>中启用<a href="https://www.npmjs.com/package/@harness-together/intelligent-ui"><strong>智能界面</strong></a>，就能直接在回答里操作图表。试试这样问：</p>
        <blockquote><p>每月预算 1 万元，固定开支占 40%。请用环形图展示预算分配，给我一个滑块调整储蓄比例，实时显示还剩多少钱可以自由支配。</p></blockquote>
        <p><strong>快速接入</strong>可以检测已安装的引擎，也能帮你安装新引擎。</p>
        <p>感谢 <a href="https://github.com/sudomarcma">@sudomarcma</a> 修复 DSH 0.3 原生工具触发额外审批的问题（<a href="https://github.com/shkzhang/dsh-together/pull/5">PR #5</a>）。</p>
      </details>
      <hr />
      <details>
        <summary><strong>2026-12-16 · <code>v0.1.18</code></strong> · <strong>扩展功能上新「增强目标」与「智能标题」+ 富文本配图介绍</strong></summary>
        <p>在<strong>扩展功能</strong>中浏览图文介绍，按需安装：</p>
        <ul>
          <li><strong>增强目标</strong>：用 <code>/goal-plus</code> 设定目标和验收条件。助手会等待后台任务完成，还能请另一位助手独立验收。</li>
          <li><strong>智能标题</strong>：自动为对话生成标题、摘要和图标，重命名时还能从三个候选标题中挑选。</li>
        </ul>
      </details>
      <hr />
      <details>
        <summary><strong>2026-12-15 · <code>v0.1.13</code></strong> · <strong>扩展功能上线，首发「侧边对话」插件</strong></summary>
        <p>在主对话右侧打开<strong>侧边对话</strong>，随时参考主对话的进展，讨论想法、拆解任务，不打断正在进行的工作。</p>
      </details>
      <details>
        <summary><strong>2026-12-15 · <code>v0.1.13</code> – <code>v0.1.15</code></strong> · <strong>新增插件内自动检查与一键更新</strong></summary>
        <p>在<strong>设置 → 智能体引擎</strong>顶部即可检查新版本，一键更新 Together。</p>
      </details>
      <details>
        <summary><strong>2026-12-11 · <code>v0.1.10</code></strong> · <strong>新增模型收藏夹 &amp; 接入 DSH 官方智能体团队协作</strong></summary>
        <p>把常用模型加入<strong>收藏夹</strong>，跨引擎一键切换。也可以按对话启用 DSH 的<strong>官方智能体团队协作</strong>。</p>
      </details>
    </td>
    <td width="36%" valign="top" align="center">
      <img src="assets/news-v0.1.29-zh.png" alt="DSH Together v0.1.29 核心新特性示意图：套件自动更新弹窗、跨工作区独立会话、思考自动摘要与扩展中心图标操作区" width="100%" />
      <p align="center"><sub><strong>v0.1.29 核心升级一览</strong><br />套件自动更新 + 跨工作区会话 + 思考摘要</sub></p>
      <br />
      <img src="assets/ext-remote-ssh-zh.png" alt="远程主机（Remote SSH）扩展预览：SSH 主机管理、全自动目录同步、资源监控与远程终端/文件浏览" width="100%" />
      <p align="center"><sub><strong>「远程主机」扩展正式上线</strong><br />SSH 远程开发 + 全自动目录同步 + 远程终端与文件</sub></p>
      <br />
      <img src="assets/ext-cc-switch-zh.png" alt="CC Switch 扩展预览：管理 19 个 AI 编程工具的供应商、实时额度、MCP 与路由配置" width="100%" />
      <p align="center"><sub><strong>「CC Switch」正式毕业为官方扩展</strong><br />19 个工具供应商 + 实时额度 + MCP 与路由管理</sub></p>
      <br />
      <img src="assets/news-v0.1.28-zh.png" alt="DSH Together v0.1.28 核心新特性示意图：按插件共享提示词与工具、工具执行自动摘要、费用与缓存洞察" width="100%" />
      <p align="center"><sub><strong>v0.1.28 核心升级一览</strong><br />按插件共享能力 + 工具自动摘要 + 费用与分叉</sub></p>
      <br />
      <img src="assets/news-style-plus.png" alt="外观风格（Style Plus）实机界面：悬浮层级架构、液态玻璃材质、Together 星轨动态画布与 Bento 起始页看板" width="100%" />
      <p align="center"><sub><strong>「外观风格」实机界面预览</strong><br />悬浮层级 + 液态玻璃 + Together 星轨画布与 Bento 看板</sub></p>
    </td>
  </tr>
</table>

<br />

## 核心特色

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🌐 一处调度所有智能体，共享 DSH 生态</h3>
      <p>在熟悉的 DeepSeek Harness 桌面端统一驾驭 <strong>10 大原生编程智能体</strong>。一键把 DSH 的插件、工具与技能共享给外部引擎，同时 100% 保留各家原生运行时、账号订阅、Hooks 与 MCP。</p>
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

## 支持的 10 大原生引擎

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

## 界面亮点聚焦

### 1. 10 引擎统一选择器、侧边模型信息卡与悬停套餐额度
打开统一选择器（或输入 `/harness`）即可切换 10 大引擎、模型与思考深度。悬停模型可查看**侧边模型信息卡**上的**综合 / 编程 / Agent / 文本**排名与引擎内相对成本。套餐额度可放在选择器底部或信息卡中；在收藏夹里，额度跟随当前悬停或聚焦的模型切换。

<p align="center">
  <img src="assets/demo-picker-tour.gif" alt="原生引擎与侧边模型能力/相对成本信息卡巡礼演示" width="96%" />
</p>

<table>
  <tr>
    <td width="58%" valign="top">
      <img src="assets/focus-model-picker.png" alt="聚焦展示：GPT-6.2-Sol 侧边模型信息卡与 引擎统一选择器" width="100%" />
      <p align="center"><strong>10 引擎选择器与侧边模型信息卡</strong><br /><sub>同屏查看上下文窗口、四维能力榜单排名、相对成本与思考深度。</sub></p>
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
      <p align="center"><strong>外观、图表与工作动效</strong><br /><sub>自定义额度环/进度条、模型卡样式与跳动/旋转/呼吸动效。流式输出时，工作图标随所在行局部更新。</sub></p>
    </td>
    <td width="33%" valign="top">
      <img src="assets/focus-settings-engines.png" alt="聚焦展示：引擎启停与拖拽排序设置" width="100%" />
      <p align="center"><strong>引擎管理与拖拽排序</strong><br /><sub>一键启停 10 大引擎，拖拽调整展示顺序。</sub></p>
    </td>
    <td width="33%" valign="top">
      <img src="assets/focus-handoff-tools.png" alt="聚焦展示：交接策略与 DSH 工具共享目录" width="100%" />
      <p align="center"><strong>交接策略与工具共享</strong><br /><sub>支持自动/摘要/共享笔记交接，按需向外部引擎开放 DSH 工具。</sub></p>
    </td>
  </tr>
</table>

---

## 极简上手

完整功能需要 [DSH `0.2.2-rc.5` 或兼容版本](docs/README.zh.md#install)。

### 第一步：安装插件

**方式一：桌面端安装（推荐）**

打开 **DeepSeek Harness Desktop → 插件 → 添加插件**，输入包名 `dsh-harness-together` 安装并启用（如提示重启，重新打开 Desktop 即可）。

**方式二：命令行安装**

```sh
dsh plugin add dsh-harness-together
# 如需指定 Profile（例如 web）：
dsh plugin --profile web add dsh-harness-together
```

### 第二步：接入一个引擎

打开 **设置 → 智能体引擎 → 常规 → 使用向导 → 快速接入**，选择想用的引擎。

- **已经安装？** 点击 **检测并刷新**，沿用现有配置。
- **还没安装？** 按向导提示完成安装和配置。

### 第三步：在对话中随时切换
像平时一样发起对话，想换引擎时点开右下角模型选择器（或输入 `/harness`），选好目标引擎与模型，在**同一条对话**里发送下一条消息即可接力。

**手动压缩。** 在空闲的会话里输入 `/hcompact`，从指令菜单选择后搜索「笔记」或 `notes`，也可以直接发送 `/hcompact notes`。DSH 的 `auto` 和 `summary` 立即使用原生摘要，`notes` 和 `minimal` 分别使用笔记与摘录、精简交接，不调用摘要模型。官方 `/compact` 保持不变。

外部引擎会在**下一条用户消息**开启新线程，保留 DSH 对话记录。`auto` 优先使用近期笔记，`summary` 请原线程总结，`notes` 使用笔记与摘录，`minimal` 只带必要的交接信息。用 `/hcompact status` 查看安排，`/hcompact cancel` 取消。已连接的 Codex 还支持 `/codex-compact` 或 `/hcompact native`，立即压缩原线程。

**指令和技能。** 在普通对话的输入框开头键入 `/`。DSH 原生菜单保持 **DSH** 组在顶部，下方显示 **Harness** 组（`/harness`、`/hcompact` 以及当前外部引擎上报的指令）和 **Skills** 组。输入 `/usage` 可筛选 Antigravity 上报的 `/antigravity-usage`；Claude Code 的 `/repo:review` 显示为 `/claude-repo-review`。选择这类带前缀的指令只会填入草稿，发送后才交给引擎执行。

在空闲会话中，首次打开菜单就可以读取 Claude Code 或 ACP 引擎的工作区指令，无需先发消息。读取目录不会向模型发送提示词。引擎未上报目录时不猜测指令；已知的终端专用指令和名称冲突项不显示。

**Skills** 始终保留 DSH 宿主技能；若外部引擎上报了同名技能，会自动过滤各引擎重复项，仅保留 DSH 技能，同时保留该引擎独有的技能。Codex 按当前账号和工作区读取可用技能；选中后只在草稿中填入 `$技能名 `，补充要求后再发送。没有可用技能时不显示该组。

---

<a id="extensions"></a>

## 🧩 扩展功能生态

打开 **设置 → 智能体引擎 → 扩展功能**，即可浏览 Together 官方精选的伴侣扩展、查看交互式图文介绍，并支持**一键安装、按需启停、版本更新与原位设置**。所有扩展均作为独立插件按需加载，不增加核心运行时开销。

### 1. 外观风格（Style Plus） · [`@harness-together/style-plus`](https://www.npmjs.com/package/@harness-together/style-plus)

为 DeepSeek Harness 与 Together 打造的全局视觉架构与桌面效率套件：支持**悬浮层级 / 经典平铺**双布局、**经典实底 / 磨砂玻璃 / 液态玻璃**三档全局材质、7 套精选色卡（含 **Together 星轨联动套装**，环境色光晕随当前活跃引擎自动流转）、**Bento 模块化起始页看板**（Token 热力图、多引擎用量统计与近期会话）以及**左下角事件提醒器**（汇总后台完成与待处理提醒，自动过滤内部子代理会话）。

<table>
  <tr>
    <td width="34%" valign="top">
      <img src="assets/news-style-plus.png" alt="外观风格浅色实机预览：悬浮层级、Bento 起始页看板与 Together 星轨画布" width="100%" />
      <p align="center"><strong>浅色模式 · Bento 看板与星轨联动</strong><br /><sub>模块化用量热力图、Together 联动卡片与全局星轨画布。</sub></p>
    </td>
    <td width="34%" valign="top">
      <img src="assets/ext-style-plus-dark.png" alt="外观风格深色实机预览：液态玻璃对话区、高对比度消息气泡与多引擎选择器" width="100%" />
      <p align="center"><strong>深色模式 · 液态玻璃对话舞台</strong><br /><sub>O(1) 视口合成长对话流畅滚动，清晰呈现高对比度用户消息气泡。</sub></p>
    </td>
    <td width="32%" valign="top">
      <img src="assets/ext-style-plus-overview.png" alt="Together 扩展功能中的外观风格图文介绍与原位设置入口" width="100%" />
      <p align="center"><strong>扩展中心详情与原位配置</strong><br /><sub>在 Together 扩展页一键安装并直接打开内嵌外观设置。</sub></p>
    </td>
  </tr>
</table>

### 2. 智能界面（Intelligent UI） · [`@harness-together/intelligent-ui`](https://www.npmjs.com/package/@harness-together/intelligent-ui)

<table>
  <tr>
    <td width="46%" valign="top">
      <p>让智能体直接在对话回复中渲染<strong>可交互图表、动态仪表盘、SVG 示意图与模拟器控件</strong>，阅读内联可视化无需额外配置模型：</p>
      <ul>
        <li>支持 <strong>SVG、OpenUI 与交互式 HTML 组件</strong>内联渲染与全屏放大查看。</li>
        <li>启用后自动通过 Together 向外置引擎（Codex、Claude Code 等）共享绘图提示词、语法校验、实时预览与作品保存工具。</li>
        <li>可选开启「自动补图」，为纯文本回答按需补充可视化界面。</li>
      </ul>
    </td>
    <td width="54%" valign="top" align="center">
      <img src="assets/news-intelligent-ui-zh.png" alt="智能界面交互式预算分配环形图与实时储蓄滑块控件" width="100%" />
      <p align="center"><sub><strong>回答内直接交互</strong> · 拖动滑块即可实时重算环形图与可支配预算</sub></p>
    </td>
  </tr>
</table>

### 3. 侧边对话（Side Chat） · [`@harness-together/side-chat`](https://www.npmjs.com/package/@harness-together/side-chat)

<table>
  <tr>
    <td width="46%" valign="top">
      <p>在 DSH 官方右侧栏挂载与当前主会话关联的<strong>独立伴随对话线程</strong>，主对话跑长任务时也能随时在旁边深挖细节、拆解方案：</p>
      <ul>
        <li>展开即自动提炼主会话进展，生成 <strong>AI 进度简报</strong>与可一键点选的追问建议卡片。</li>
        <li>内置 <code>main_session_records</code> 工具按需懒加载主对话片段，无需手动复制冗长上下文。</li>
        <li>基于标准 DSH 会话构建，原生支持 Together 跨引擎模型切换与多条侧边线程管理。</li>
      </ul>
    </td>
    <td width="54%" valign="top" align="center">
      <img src="assets/news-side-chat.png" alt="侧边对话右侧栏界面：关联主对话的 AI 欢迎简报与一键追问卡片" width="84%" />
      <p align="center"><sub><strong>伴随式右侧栏线程</strong> · 不打断主工作流，随时核查风险与规划下一步</sub></p>
    </td>
  </tr>
</table>

### 4. 增强目标（Goal Plus） · [`@harness-together/goal-plus`](https://www.npmjs.com/package/@harness-together/goal-plus)

<table>
  <tr>
    <td width="46%" valign="top">
      <p>在原生 <code>/goal</code> 之外提供面向长周期自主任务的<strong>增强目标模式（<code>/goal-plus</code> 或 <code>/增强目标</code>）</strong>，真正做到「后台任务等得稳、验收通过再收尾」：</p>
      <ul>
        <li><strong>后台任务自动让位</strong>：检测到同会话有运行中的后台任务时自动挂起等待，且默认不消耗续跑轮次。</li>
        <li><strong>跨引擎独立验收助手</strong>：可指定任意 DSH 模型或 Together 外置引擎（如 Codex、Claude Code）担任隐藏验收裁判，对照停止条件逐项核查，未达标自动唤醒主代理继续修复。</li>
        <li><strong>独立输入框控制栏</strong>：可视化编辑多行目标与停止条件，一键暂停、手动触发验收或查看隐藏验收日志。</li>
      </ul>
    </td>
    <td width="54%" valign="top" align="center">
      <img src="assets/news-goal-plus.png" alt="增强目标（Goal Plus）控制栏与独立停止条件验收预览" width="92%" />
      <p align="center"><sub><strong>独立目标控制栏</strong> · 后台任务智能让位 + 跨 Harness 隐藏验收裁判</sub></p>
    </td>
  </tr>
</table>

### 5. 智能标题（Smart Titles） · [`@harness-together/smart-titles`](https://www.npmjs.com/package/@harness-together/smart-titles)

<table>
  <tr>
    <td width="46%" valign="top">
      <p>接管会话标题生成流程，在<strong>单次轻量辅助模型调用</strong>中一步产出精炼标题、可检索摘要与单色侧栏图标：</p>
      <ul>
        <li><strong>一次请求三合一</strong>：同步生成会话标题、搜索描述以及经过安全清洗、自动适配明暗主题的 <code>24×24</code> 单色 SVG 图标（图标支持随时开关）。</li>
        <li><strong>重命名三视角候选</strong>：打开会话重命名弹窗时，自动围绕「主题范围 / 核心焦点 / 结论要点」提供 3 个候选标题与图标预览。</li>
        <li><strong>无缝覆盖外置引擎</strong>：自动监听 Codex、Claude Code、ZCode 等外置 Harness 的投影回复并补全标题与图标。</li>
      </ul>
    </td>
    <td width="54%" valign="top" align="center">
      <img src="assets/ext-smart-titles.png" alt="智能标题（Smart Titles）单次请求生成标题、搜索摘要与单色 SVG 侧栏图标预览" width="92%" />
      <p align="center"><sub><strong>标题 + 摘要 + 单色图标一步到位</strong> · 兼容全部外置 Harness 会话</sub></p>
    </td>
  </tr>
</table>

### 6. 远程主机（Remote SSH） · [`@harness-together/remote-ssh`](https://www.npmjs.com/package/@harness-together/remote-ssh)

<table>
  <tr>
    <td width="46%" valign="top">
      <p>把 SSH 远程服务器直接接入 DeepSeek Harness 工作流，让本地与远程智能体在同一界面无缝协同开发：</p>
      <ul>
        <li><strong>多主机统一接入</strong>：自动识别 <code>~/.ssh/config</code>，也支持直连 IP、密钥与密码主机，每台主机配有专属状态标识与实时 CPU / 内存 / GPU 资源监控。</li>
        <li><strong>全自动目录同步与纯远程模式</strong>：支持本地项目与远程目录自动双向同步，也支持不落盘的纯远程开发模式，配合受远程路径边界保护的 <code>remote_*</code> 智能体工具安全操作远端代码。</li>
        <li><strong>内嵌远程终端与远程文件</strong>：在 DSH 内直接打开远程交互式终端与远端文件浏览标签页，调试、看日志与改配置无需反复切窗。</li>
      </ul>
    </td>
    <td width="54%" valign="top" align="center">
      <img src="assets/ext-remote-ssh-zh.png" alt="远程主机（Remote SSH）扩展预览：SSH 主机管理、全自动目录同步、资源监控与远程终端/文件标签页" width="96%" />
      <p align="center"><sub><strong>一站式 SSH 远程开发</strong> · 目录自动同步 + 路径边界保护 + 内嵌终端与文件</sub></p>
    </td>
  </tr>
</table>

### 7. CC Switch · [`@harness-together/cc-switch`](https://www.npmjs.com/package/@harness-together/cc-switch)

<table>
  <tr>
    <td width="46%" valign="top">
      <p>内核基于开源项目 <a href="https://github.com/farion1231/cc-switch"><strong>farion1231/cc-switch</strong></a>（MIT License），将成熟的多工具配置中心原生融入 DSH 桌面端：</p>
      <ul>
        <li><strong>覆盖 19 个 AI 编程工具</strong>：统一管理 Claude Code、Codex、Gemini CLI、OpenCode、Cursor 等主流工具的 API 供应商、模型映射与本地配置。</li>
        <li><strong>官方账号额度与代理路由</strong>：实时查看多账号与套餐剩余额度，内置本地代理与自动故障转移路由，并与 Together 模型目录实时联动。</li>
        <li><strong>MCP、Skills 与提示词集中治理</strong>：跨工具一键同步 MCP 服务、技能与常用提示词，免去逐个配置文件手动维护的繁琐。</li>
      </ul>
    </td>
    <td width="54%" valign="top" align="center">
      <img src="assets/ext-cc-switch-zh.png" alt="CC Switch 扩展预览：管理 19 个 AI 编程工具的供应商、实时额度、MCP 与路由配置" width="96%" />
      <p align="center"><sub><strong>多工具配置与额度中枢</strong> · 开源内核 <a href="https://github.com/farion1231/cc-switch">farion1231/cc-switch</a> 驱动</sub></p>
    </td>
  </tr>
</table>

### 8. 消息回溯（Message Rewind） · [`@harness-together/rewind`](https://www.npmjs.com/package/@harness-together/rewind)

<table>
  <tr>
    <td width="46%" valign="top">
      <p>为任意历史消息与待处理插话提供<strong>一键回溯与重编辑</strong>能力，改需求、调提示词不再需要从头重开会话：</p>
      <ul>
        <li><strong>任意节点回溯重发</strong>：点击历史消息即可撤回到该节点并重新编辑发送，或编辑仍在排队中的插话内容。</li>
        <li><strong>无缝衔接原生分叉与交接</strong>：回溯或从中间节点分叉时自动适配各引擎的原生分叉或切点交接机制，保持上下文干净连贯。</li>
        <li><strong>全引擎通用</strong>：同时覆盖 DeepSeek Harness 与全部外置智能体引擎，保持统一流畅的撤销与探索体验。</li>
      </ul>
    </td>
    <td width="54%" valign="top" align="center">
      <img src="assets/ext-rewind-zh.png" alt="消息回溯（Message Rewind）扩展预览：一键回溯并重编辑任意已发消息或待处理插话" width="96%" />
      <p align="center"><sub><strong>一键回溯重编辑</strong> · 任意节点改写提示词，自动同步多引擎上下文</sub></p>
    </td>
  </tr>
</table>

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
