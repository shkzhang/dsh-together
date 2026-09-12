# AGENTS.md

`dsh-federated-harness`：DeepSeek Harness 的联邦 Harness 插件，独立 git 仓库。

## 项目定位

- 本目录是一个 **DSH 插件**，由 Host 半边（Bundle：`src/index.ts`、provider、runtime）与 Client 半边（`src/client/`，`dsh.client` 清单 + `lib/client.js`）组成。
- **禁止直接修改 DSH 源码。** 上游仓库（`../..`，DeepSeek Harness 本体）的 `packages/`、`apps/`、`vendor/`、`docs/`、`scripts/`、`benchmarks/` 等**只作为插件开发参考**：用于查协议、事件、slot、Service Definition 与样例实现；不得编辑、不得提交、不得在上游工作区留下改动。
- 插件只使用 DSH 已公开的扩展点：Cordis 插件与服务、`agent/pre-step` 等类型化事件、client slot（例如 `conversation.input.model`、`conversation.chat.assistant-actions`）、Remote/Typert 面、`dsh.bundle`/`dsh.client` 清单与 Bundle patch 层。
- 确实需要 DSH 核心改动时（例如为用户消息行新增插件操作槽）：不要先改上游代码。把结论与最小补丁草案写进本目录的 Agent Note，向用户说明影响，由用户决定是否向上游提 PR。

## 命令（在本目录执行）

- 类型检查：`node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`
- 单元测试：`node node_modules/vitest/vitest.mjs run`
- 构建：`node scripts/build.mjs`
- 启动带插件的 Web：`bash scripts/start-web.sh --port 3080`
- 沙箱内 `pnpm` 可能被拦（网络/IPC），优先用上面的直接命令。

## 测试模型（固定）

验收、探针与任何自动化测试只能使用下列模型，换用其它模型即视为无效验证：

| Harness | 模型 id |
| --- | --- |
| DSH | `deepseek-v4.1-flash` |
| Codex | `gpt-5.6-luna` |
| Claude Code | `deepseek-v4.1-flash` |

每条 Harness 路由都要先切到对应模型再跑；探针输出需带会话日志或 DOM 证据。

## 版本控制

- 提交发生在**本目录**的 git 仓库；不要动上游仓库的工作区或索引。
- 中英文档成对维护：改完 `README.md` / `README.zh.md` 后，在仓库根执行
  `node --import tsx/esm scripts/verify-translation-pairing.ts --write plugins/federated-harness/README.md`
  重新记录配对哈希（该脚本只读上游工作区，写本目录的 `README.i18n.yaml`）。Agent Note 同样保持中英成对并更新各自的 `.i18n.yaml`。

## 约定

- 默认中文交流。
- Client 文案进 `src/client/locales.ts` 的中英词典，不硬编码。
- 非平凡改动带 Agent Note（`.agents/notes/implemented/<kind>/`）。
- 工具与事件映射保持“模型可见即被记录”：投影产物必须能从 Session 日志重放。
