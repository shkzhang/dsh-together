# 联邦远程 MCP 按产品注入，与记住选择的种子机制

日期：2026-09-21

远程启动翻译继续支持显式调用；[协作默认设置决策](../feature/2026-11-17-harness-collaboration-defaults.zh.md)关闭自动挂接。下文的选择与沙盒决策继续有效。

## 决策 1：远程 MCP 注入保持按产品翻译，不存在统一接口

三个受支持产品没有共同的工具注入接口，`remoteMcp` 轮次字段因此保持为由各提供方自行翻译的契约：

- **Codex**：`-c mcp_servers.dsh_remote_ssh.command/args` argv 覆盖。恢复重拉必须重复这些覆盖——最初的实现在重连时丢弃了覆盖项，会话中段悄然失去远程工具（`tests/codex-reconnect.spec.ts` 固定两次拉起都携带）。
- **Claude Code**：Agent SDK 的 `mcpServers` 选项，SDK 会将其转为进程的 `--mcp-config`；SDK 自身的重拉也会重新应用。
- **ZCode**：没有逐轮注入点。会话在启动时读取 workspace 级 MCP 配置（`<cwd>/.zcode/config.json`，严格 schema，自动连接），因此提供方在 `session/create` 之前把服务器条目合并进该文件（`writeZcodeWorkspaceMcp`），并携带同 scope 的 `.agents/mcp.json`——新建 `.zcode` 文件会遮蔽后者。合并前已创建的会话在该工作区的下一个会话获得工具。DSH Desktop 在 Electron 中承载插件时，条目会携带 `ELECTRON_RUN_AS_NODE=1`；没有它，外部 stdio 客户端会把 Electron helper 当桌面进程启动，而不是当作 Node 执行。

"改写每个产品的用户级配置"的替代方案被否决：它把远程工具泄漏到镜像工作区之外的对话，并与用户自己的配置冲突。逐轮注入（Codex、Claude）与 workspace 级配置（ZCode）让工具只附着在镜像工作区上。

## 决策 2：记住的选择为全新 Session 状态播种

`RemoteBridgeSettings.lastSelection` 记录每次经 `FederatedHarnessRuntime.select()` 提交的选择；`seedSelectionFrom` 将其与面板的按 Harness 默认值折叠为三个表面共同使用的种子，优先级如下：

1. `lastSelection`（`rememberSelection !== false` 时），包括 Harness 与模式——用户自己的近期选择优先；
2. 面板 `defaults[harness]` 条目补齐缺失的模型或思考强度；
3. Bundle 的 `newConversation` 默认值兜底。

同一份种子同时供给 `FederatedStateStore` 的 fresh 状态（下一轮的宿主事实）与投影 `init()`（输入框芯片的客户端事实），新对话无需先跑一轮即显示并运行记住的选择。面板的 `disabled` 开关在宿主加载时与配置启停同样生效，指向已停用适配器的默认值回落到 `dsh`，而不是让每个 Session 失败。

## 决策 3：面板的沙盒默认值寄居在自动审批文档中

`AutoApproveSettings.defaultSandbox`（缺省 = 部署默认）通过活的 `defaultSandbox()` seam 覆盖外部轮次权限快照的起始沙盒，与 `network` 的既有流向一致。`read-only` 使每次外部写入都成为由审查链应答的审批询问；Session 自己记录的开关仍然高于两者。
