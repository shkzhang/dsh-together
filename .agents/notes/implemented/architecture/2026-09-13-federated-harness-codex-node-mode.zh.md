# Agent Note：Electron 宿主下的 Codex 子进程以 Node 模式启动

Status: implemented

[English](2026-09-13-federated-harness-codex-node-mode.md) | 中文

## 问题

DSH Desktop 把 harness 托管在 Electron 里，因此那里的 `process.execPath` 是 Electron helper 二进制，且 harness 交给子进程的环境里没有 `ELECTRON_RUN_AS_NODE`。Codex 提供方拉起的是 `[process.execPath, <插件>/@openai/codex/bin/codex.js, 'app-server', '--stdio']`，而该二进制不会把一个脚本当 Node 程序执行：子进程一个字节都没写进 stdout 就退出，JSON-RPC 传输层只能报告自己的输入关闭。于是 Codex 的每条路径都以同一方式失败——模型菜单显示「未返回任何模型」「读取模型列表失败：JSON-RPC input closed」，轮次也无法启动——而探针又丢弃了子进程的 stderr，客户端和 host 日志都拿不到原因。同样的代码在终端里的 `dsh` 下正常，因为那里的 `process.execPath` 是 Node 二进制。

## 决定

只要 `process.versions.electron` 存在，`spawnEnv()` 就补上 `ELECTRON_RUN_AS_NODE: '1'`，让模型探针和每个受管轮次都以终端里 `codex` 相同的方式启动同一份 `@openai/codex/bin/codex.js` shim。保留 shim——而不是在这里自行解析平台原生二进制——使上游的平台解析、包管理器标记（`CODEX_MANAGED_PACKAGE_ROOT`、`CODEX_MANAGED_BY_PNPM`）、信号转发与退出码镜像保持原样。

探针现在携带事实，而不只是传输层错误：保留 4 KB 的 stderr 尾巴、子进程的退出结果，以及 30 秒上限是否触发。`listModels()` 把读不到的目录报告为 `federated-harness: Codex model probe produced no catalog: <传输层错误>; app-server exited with code N; app-server stderr: …`，超时结束时则直接点明该上限。`src/index.ts` 里的加载期预热从吞掉失败改为按 warn 记录。

## 影响

在 `process.execPath` 是 Node 二进制的宿主上行为不变：该标志只在 Electron 下添加。插件从此依赖一条宿主事实——托管在 Electron 里的 harness 必须为每个需要跑 Node 的子进程显式写上 Node 模式——这条事实从插件自身代码里看不出来，因此记录在此。

失败保持可诊断。app-server 拒绝自己的 Codex home（写权限、被占用或读不了的状态库、缺失的平台包）时，客户端与 host 日志都能拿到它自己的说明，而不是一个「JSON-RPC input closed」。

## 验证

`node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`、`node node_modules/vitest/vitest.mjs run`（19 个文件、109 个用例）与 `node scripts/build.mjs` 全部通过。`tests/codex-model-probe.spec.ts` 覆盖：经 shim 读取目录、在桩出来的 Electron 宿主机上出现该标志而在其它宿主上不出现、失败文本携带 app-server 的 stderr 与退出码、以及超时文本。

在受影响的机器上，通过 Electron helper 的握手（`[Helper, bin/codex.js, 'app-server', '--stdio']`）在加上该标志后回答了 `initialize` 并返回六个模型，不加时 stdout 为零字节。Codex 路由使用的模型为 `gpt-5.6-luna`。
