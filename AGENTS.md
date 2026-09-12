# AGENTS.md

`dsh-federated-harness`：DeepSeek Harness 的联邦 Harness 插件，独立 git 仓库。

## 项目定位

- 本目录是一个 **DSH 插件**，由 Host 半边（Bundle：`src/index.ts`、provider、runtime）与 Client 半边（`src/client/`，`dsh.client` 清单 + `lib/client.js`）组成。
- **默认不修改 DSH 源码。** 上游仓库（`../..`，DeepSeek Harness 本体）的 `packages/`、`apps/`、`vendor/`、`docs/`、`scripts/`、`benchmarks/` 等用于查协议、事件、slot、Service Definition 与样例实现；不要在上游工作区留下与授权范围无关的改动。
- 插件只使用 DSH 已公开的扩展点：Cordis 插件与服务、`agent/pre-step` 等类型化事件、client slot（例如 `conversation.input.model`、`conversation.chat.assistant-actions`）、Remote/Typert 面、`dsh.bundle`/`dsh.client` 清单与 Bundle patch 层。
- **上游补丁只在用户明确授权后做**（例如为用户消息行新增插件操作槽、给工具卡片新增细节槽）。授权后仍受这些约束：① 开在上游仓库的独立分支（`codex/<主题>`），一次提交只解决一个问题，便于官方合并或整体 revert；② 尽量新增 slot / 新增可选字段 / 改一处渲染点，不改既有语义；③ 提交信息写明"为什么插件无法只靠公开扩展点实现"；④ 在本目录写 Agent Note 记录改动的文件清单、重建命令与回退方式；⑤ 改完重建受影响的上游包（`pnpm run build:lib:client`，或该包自己的 `tsdown`）并重启 `dsh web`，在真实页面验证后才算完成。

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
