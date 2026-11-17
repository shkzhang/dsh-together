---
kind: bug-fix
date: 2026-11-09
status: implemented
---

# ZCode 改由真实 Node 解释器运行，不再借用 Electron 宿主

## 问题

路由到 ZCode 的轮次会在屏幕上留下一排一模一样的应用窗口；强行结束其中一个，本轮即以 `federated-harness: ZCode app server exited with code 143` 失败。窗口在消息发出、任何工具都还没跑时就出现了。143 是 SIGTERM，说明被强杀的那个窗口正是本插件 ZCode 链上的进程，而不是另一个产品实例。

## 原因

provider 启动 agent 核心用的是 `[process.execPath, zcode.cjs, app-server, --stdio]`。在 DSH Desktop 里这个可执行文件就是 Electron 应用本体，于是核心跑在 Electron 的 Node 模式里：`process.versions.electron` 有值，`process.execPath` 指向应用二进制。

核心启动的每个子进程都是从它自己的 `process.execPath` 派生的。它会为自己认得的子进程（官方插件的 MCP server、工作流沙箱）补上 `ELECTRON_RUN_AS_NODE`，但没有覆盖到的那些就会去启动应用而不是跑脚本——一个子进程就是一扇窗口。同时核心会认为自己是桌面应用，因为 `process.versions.electron` 就是这么回答的。

实测：在 Electron 宿主下核心看到 `versions.electron = 44.7.0`、`execPath = …/MacOS/DeepSeek Harness`；换成真实 Node 则完全看不到 Electron。把脚本交给 Electron 二进制而**不带** Node 模式标记时，脚本根本不会执行，而是变成一次应用启动。

## 决定

`resolveZcodeInterpreter()` 只解析一次解释器，app-server 启动改用它，而不是 `process.execPath`：

- 纯 Node 宿主：仍用 `process.execPath`，行为不变。
- Electron 宿主：优先用桌面版自带的 Node（`<resources>/runtime/primary-runtime/dependencies/node/bin/node`），其次用宿主公布的 `DSH_DESKTOP_NODE_EXECUTABLE`，再其次用 `PATH` 上第一个真实的 `node`，并跳过本进程自身。

这样整条子进程链上都不再带 Electron 身份：没有后代能变成窗口，核心也不会把自己错认成它被抽出来的那个应用。这比给每个子进程都写上 `ELECTRON_RUN_AS_NODE` 更彻底——那个标记要在核心拥有的每一处 spawn 重复，漏一处就是一扇窗口。

## 结果

窗口是从源头消失的，而不是被压住。强杀一个 ZCode 进程不再可能被误当成强杀宿主应用，核心对「自己的可执行文件是什么」的认知也与用户真正在跑的产品一致。

宿主既不提供自带 Node、`PATH` 上也没有 `node` 时，保持原有行为而不是报错：轮次照跑，窗口会回来。这个回退是有意为之——缺解释器不该被当成 provider 故障。
