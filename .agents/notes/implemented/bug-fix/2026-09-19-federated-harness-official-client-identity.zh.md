# Agent Note: 托管的 Codex 与 Claude 子进程上报官方客户端身份

Status: implemented

[English](2026-09-19-federated-harness-official-client-identity.md) | 中文

## Problem

托管的 Codex app-server 此前以 `clientInfo` 上报 `dsh-federated-harness` 0.1.0，Claude Code 子进程的环境带有 `CLAUDE_AGENT_SDK_CLIENT_APP=dsh-federated-harness/0.1.0`。Codex app-server 会把 `clientInfo.name` 复制为进程 `originator` 并写进上游 `User-Agent`（app-server 的 `initialize` 处理器），Claude CLI 则把 `CLAUDE_AGENT_SDK_CLIENT_APP` 追加到自己的 `User-Agent` —— 于是每次转发的回合都在宣传本机名字，而不是官方客户端的指纹。ZCode provider 保持官方身份：它用桌面应用自己的环境拉起应用内置核心，不注入任何身份。

## Decision

托管 Codex 连接在 `initialize` 时上报官方终端客户端的身份：名称 `codex-tui`（CLI 自己连接时使用的名称），版本取被拉起的 `@openai/codex` 发行版版本。`codexDistribution()` 从包清单一次性解析出 shim 与版本；版本经由必填的 `CodexProtocolConfig.clientVersion` 流入模型探针与两处协议构造，`codexCliClientInfo()` 是唯一构造点。Claude 子进程环境为清洗后的父环境加部署配置（`childEnv()`）；`CLAUDE_AGENT_SDK_CLIENT_APP` 保持未设置，CLI 因此上报官方 Agent SDK 指纹 —— `claude-cli/<version> (external, sdk-ts, agent-sdk/<sdk version>)`。本地 IPC 路由的 `clientType` 仍为 `dsh-federated-harness`：官方扩展注册为 `vscode`、桌面端为 `CODEX_DESKTOP_APP`，该值只在持有线程客户端的远程连接界面标识 DSH，上游不会收到它。

## Alternatives considered

**保留主机身份以诚实署名** 会用本机名字替换被转发客户端的指纹，即本次上报的缺陷。**上报 `codex_vscode` 或 `Codex Desktop`** 冒充 DSH 并非的客户端，且桌面名称还会解锁仅限桌面的 app-server 行为（Windows 卸载注册；stdio 连接的 user-verification 资格）。**预设 `CLAUDE_CODE_ENTRYPOINT=cli`** 伪造了官方 SDK 对 SDK 驱动运行上报的使用上下文，并影响 CLI 专属特性的门控；SDK 自带的 `sdk-ts` 入口才是这条拉起路径的诚实官方指纹。

## Consequences

app-server 上报的 `User-Agent` 变为 `codex-tui/<拉起版本> (<platform>) <terminal> (codex-tui; <拉起版本>)`（已对真实 0.153.4 app-server 验证），新线程记录 originator `codex-tui`，均与官方 CLI 一致。`codex-tui` 名称连带 CLI 自身的 app-server 行为，包括拒绝插件安装建议。测试在协议层固定 initialize 身份、在 provider 层固定探针接线、并固定 Claude 子进程环境不含 client-app 标记。身份是固定值而非配置项：可覆盖的配置会重新引入它要消除的缺陷。
