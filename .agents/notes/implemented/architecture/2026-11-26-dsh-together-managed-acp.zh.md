# Agent Note：受管 ACP 会话与交接回执

Status: implemented

[English](2026-11-26-dsh-together-managed-acp.md) | 中文

## 决策

通过 DSH subprocess 服务，在本机产品 CLI 的标准管道上运行 ACP v1。OpenCode 选择 ACP，而非 T3 Code 参考实现的专用 HTTP 适配器。两种启动方式均不经 shell，Windows 接受原生 `.exe`。是否注册由宿主 profile 决定。

发送前保存新分配的原生 ID，不结算 DSH 轮次或清除待交接状态。每个目标、DSH 轮次和历史继承代际有一个排他回执，保存原生 ID 和历史哈希。发送前写入回执，收到匹配的有效 `session/prompt` 响应后才确认。未确认不能区分提示未发送与已被产品接收，因此不会重连重投。用户后续发起新轮次可创建新尝试，不承诺跨轮恰好投递一次。

续接时忽略 `session/load` 重放的历史；DSH Session 已保存共享记录。ACP 只桥接单次权限请求，不能执行 DSH 沙箱，所以仅用于已具备完整访问、网络访问及交互审批的会话。

## 证据

无凭证回放覆盖启动、初始化、续接、允许和拒绝、提示分块、回执状态、取消和断线；不包含登录后的 CLI 或 Desktop 实测。
