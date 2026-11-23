# AGENTS.md

`dsh-federated-harness`：DeepSeek Harness 的联邦 Harness 插件，独立 git 仓库。

## 项目定位

- 本目录是一个 **DSH 插件**，由 Host 半边（Bundle：`src/index.ts`、provider、runtime）与 Client 半边（`src/client/`，`dsh.client` 清单 + `lib/client.js`）组成。
- **禁止修改 DSH 源码；每次例外都要逐次获得用户同意。** 上游仓库（`../..`，DeepSeek Harness 本体）的 `packages/`、`apps/`、`vendor/`、`docs/`、`scripts/`、`benchmarks/` 等**只作为插件开发参考**：用于查协议、事件、slot、Service Definition 与样例实现。一次 "这次允许" 只对它当时说明的那件事生效，不得被推广为长期机制；未获明确同意时不得编辑、不得提交、不得在上游工作区留下改动。
- 插件只使用 DSH 已公开的扩展点：Cordis 插件与服务、`agent/pre-step` 等类型化事件、client slot（例如 `conversation.input.model`、`conversation.chat.assistant-actions`、`conversation.input.left`）、Remote/Typert 面、`dsh.bundle`/`dsh.client` 清单与 Bundle patch 层。
- **适配优先于改上游。** 官方没有对应 slot 时，先在插件侧适配（包括官方已发布的稳定 DOM 锚点，如 `data-chat-call-id`、`data-state`、`bodyWrap`），并把耦合点与失效条件写进 Agent Note；只有在插件侧确实做不到、且用户逐次同意后才动上游。
- 插件必须在**官方原版 DSH** 上可用：任何功能都不得依赖未合并的上游补丁。当前唯一被用户接受的例外是 `codex/drop-replaced-rows` 分支上 `packages/client/ui-conversation` 的 assembler 显示修复（"被替换的行不再渲染"），它只影响编辑消息后的旧行是否消失；除它以外上游保持官方状态。

## 命令（在本目录执行）

- 类型检查：`node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`
- 单元测试：`(cd ../.. && node plugins/federated-harness/node_modules/vitest/vitest.mjs run --config plugins/federated-harness/vitest.config.ts)`。界面测试从工作区根加载宿主组件源码。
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
| ZCode | `GLM-5.3`（账号级选择，目录按端点注册表） |

每条 Harness 路由都要先切到对应模型再跑；探针输出需带会话日志或 DOM 证据。ZCode 在账号层面选模型，验证它时保持登录账号的默认模型（目录行来自端点注册表），并在证据中记录结果 JSON 的 usage 与模型。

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
