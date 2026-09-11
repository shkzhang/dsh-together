# Agent Note：向其他客户端持有的 Codex thread 写入

Status: implemented

[English](2026-09-11-federated-harness-shared-thread.md) | 中文

## 问题

Codex 对同一个 thread 的 writer 做了串行化：只要另一个 Codex 进程——现实中就是打开着该对话的桌面端——已经加载了该 thread，app-server 就会以 “already has an active writer” 拒绝 `thread/resume`。因此受管提供方无法继续用户正同时在看的对话，唯一出路是在该客户端关闭会话，或把 DSH 迁到隔离的 `CODEX_HOME`，而那会把用户的 thread 一分为二。

## 决定

Codex 提供方改为回退到持有该 thread 的那个客户端。同一台机器上的 Codex 客户端共用 `$CODEX_HOME/ipc/ipc.sock` 上的本机 IPC router，router 会把 follower 的控制请求转给 thread 的 owner，因此任何时刻都只有一个客户端执行轮次。遇到 active-writer 拒绝时，提供方连接该 router，以 `dsh-federated-harness` 完成握手，并发送方法版本为 2 的 `thread-follower-start-turn`，同时携带旧版 `turnStartParams` 与新版 `turnStart` request/context 两种信封，以适配两种 owner 实现。引导提示词走 `thread-follower-steer-turn`，中断走 `thread-follower-interrupt-turn`，因此停止会真正到达 owner，而不只是停在 DSH。

内容经由 app-server 的只读历史返回。当其他客户端持有 writer 时，`thread/turns/list` 配 `itemsView: "full"` 仍然可用，因此提供方轮询它，按顺序遍历每个 turn 的 item，并用受管路径同一套 item 映射投影尚未发出的 item：运行中的工具先发出开始，落定的 item 发出结果，`userMessage` 被跳过，因为用户输入已由 DSH 循环持有。turn 的 status 离开 `inProgress` 即结束。

## 影响

writer 仍然唯一，因此两个客户端绝不会并发执行同一 thread；DSH 是跟随而不是争抢。有三点与受管路径不同，并已作为限制写入文档：内容以 item 粒度到达而非 token 增量；这类轮次的审批与原生对话框留在持有它的客户端，因为桌面端没有提供 follower 审批桥；owner 拒绝请求时会回落到那条可操作的冲突提示。`codex.attachedOwner: false` 可完全关闭该回退，而隔离的 `codex.home` 永远不会走到这条路径，因为那个 home 没有桌面 router。

## 验证

插件 typecheck 与 65 例 Vitest 套件通过，覆盖 router 分帧、握手、请求信封、`no-client-found` 重试、拒绝上抛，以及 follower 的投影、去重、中断与失败处理。针对运行中的 Codex 桌面 router 的只读探针确认握手会返回真实 client id，且对无客户端持有的 thread 做 owner 发现时不会报错，而是没有回答。完整的 follower 轮次尚未在真实的桌面持有 thread 上执行：这需要用户的 Codex 应用持有 DSH 被要求继续的对话，因此写入路径由 router 替身与只读历史测试覆盖。
