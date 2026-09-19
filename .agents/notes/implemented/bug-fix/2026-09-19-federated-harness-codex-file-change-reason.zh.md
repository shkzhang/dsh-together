# Agent Note: Codex 的文件变更会说明它为何需要审批

Status: implemented

[English](2026-09-19-federated-harness-codex-file-change-reason.md) | 中文

## 问题

Codex 的文件变更在需要审批时不会在转录里留下任何解释。已安装的 app-server 的 `fileChange` 条目恰好只有 `{type,id,changes,status}` —— 在 0.153.4 上执行 `codex app-server generate-json-schema` 可确认 —— 因此卡片只能列出变更，而促成这次询问的拒绝原因只存在于转瞬即逝的审批提示里。已在一段生产 Codex 路由会话上复现：其工作区里的 `paper` 是指向工作区外 SynologyDrive 目录的符号链接，共 5 次文件变更、3 次理由为「command failed; retry without sandbox?」的审批，而每张编辑卡都没带原因。Codex 自己在推理里已经得出了原因（"sandbox resolves symlinks, so the target is outside the workspace root"），但没有任何东西把它带到卡片上。

## 决定

**由连接补齐条目无法自述的部分。** `item/fileChange/requestApproval` 带有 `reason`；协议按原生条目 id 记下它，并把该理由与会话工作区一起交给完成的条目（`CodexItemContext`）。`codexToolCompleted` 与 `codexItemEvents` 接收该上下文，在变更列表上方打印说明行：状态为 `failed` 或 `declined` 时说明状态、Codex 自己的理由、以及真实位置落在工作区之外的每个变更路径。无需解释的变更保持与之前逐字节一致的输出，因此只有需要解释的情形发生变化。

**工作区边界是算出来的，不是猜的。** 路径经 `realpathSync` 逐级回溯到最近的存在祖先解析，因此尚不存在的目标（新增文件）也能解析；逃出工作区的符号链接会写成 `路径 -> 真实路径`。最多列出 5 条，其余归并说明。这正是这次升级背后的**事实**：沙箱会解析符号链接，所以一个看起来在工作区内的路径仍可能是工作区外的写入。

## 备选方案

**从 app-server 读取失败信息**不可行：条目本身不带任何失败文本，核心内部的 `PatchApplyEndEvent.stderr` 从不外发。**只打印 Codex 的理由**等于重复审批提示已经显示过的那句话，真正可行动的事实是哪个目标离开了工作区、它实际在哪。**不解析路径、笼统归咎于沙箱**是在猜一个本连接能够核实的原因。**借自动审批的评审条渲染**会把「评审结论」与「产品拒绝」混为一谈，且需要为工具结果正文已经承载的文本再造一条 host→client 通道。

## 后果

被升级的编辑现在能在用户正看的卡片里自我解释；被拒绝或失败的变更会说明状态，而不是只显示变更列表。投影仍然只用于展示：不向 Codex 追加任何内容、不新增会话事件类型、客户端无需改动 —— 说明文本随工具结果正文呈现，也就是评审条已经在注入的同一个表面。测试覆盖理由行、带真实符号链接夹具的越界路径行、被拒绝变更的错误标志、工作区内变更的逐字节不变输出、无工作区时不作推断，以及从审批请求到已发出卡片的协议接线。
